import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { symlink, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { DataSource } from 'typeorm';
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { NestFactory } from '@nestjs/core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const require = createRequire(import.meta.url);

// Compile the tested routes and MCP registration with the server's actual
// decorator metadata, even when the client suite runs from a clean checkout.
export async function startSiteRuntime(directory) {
  const server = join(root, 'apps/server');
  const modules = join(root, 'node_modules');
  const output = join(directory, 'apps/server/dist');
  await symlink(modules, join(directory, 'node_modules'), 'dir');
  const config = join(directory, 'tsconfig.json');
  await writeFile(config, JSON.stringify({
    extends: join(server, 'tsconfig.json'), include: [],
    compilerOptions: { outDir: output, declaration: false, sourceMap: false },
    files: ['modules/site-access/personal-vault.controller.ts', 'modules/site-access/personal-vault-agent.controller.ts',
      'modules/credentials/credentials-agent-env.controller.ts', 'modules/mcp/tools/site-access-tools.ts',
      'modules/mcp/shared/tool-authz-gate.ts']
      .map(path => join(server, 'src', path)),
  }));
  await promisify(execFile)(process.execPath, [join(modules, 'typescript/bin/tsc'), '-p', config], { cwd: directory });
  // db.ts constructs default DataSources on import. Their only possible
  // targets in this worker are disposable local sql.js files.
  const dbEnvironment = {
    DB_TYPE: 'sqlite', AGENT_DEV_MODE: 'false', ENCRYPTION_KEY: randomUUID(), SQLJS_DB_PATH: join(directory, 'bootstrap.db'), SQLJS_ONTOLOGY_DB_PATH: join(directory, 'ontology.db'),
  };
  const original = Object.fromEntries(Object.keys(dbEnvironment).map(key => [key, process.env[key]]));
  Object.assign(process.env, dbEnvironment);
  const load = name => require(join(output, name));
  const { Account, User, RuntimeHost, ApiKey, Credential, PersonalVaultLogin, PersonalVaultLoginHost, PersonalVaultAccessLog, PersonalVaultHandoff, PersonalVaultOtpProposal,
    PersonalVaultPayment } = load('entities/index.js');
  const { CredentialsAgentEnvController } = load('modules/credentials/credentials-agent-env.controller.js');
  const { AgentAuthGuard } = load('common/guards/agent-auth.guard.js');
  const { ApiKeyService } = load('services/api-key.service.js');
  const { LogService } = load('services/log.service.js');
  const { PersonalVaultController } = load('modules/site-access/personal-vault.controller.js');
  const { PersonalVaultAgentController } = load('modules/site-access/personal-vault-agent.controller.js');
  const { PersonalVaultService } = load('modules/site-access/personal-vault.service.js');
  const { VaultPaymentService } = load('modules/site-access/vault-payments.js');
  const { HostSudoService } = load('modules/agent-manager/host-sudo.service.js');
  const { AccountAccessService } = load('services/account-access.service.js');
  const { AuthService } = load('services/auth.service.js');
  const { AuthGuard } = load('common/guards/auth.guard.js');
  const { registerSiteAccessTools } = load('modules/mcp/tools/site-access-tools.js');
  const { installToolAuthzGate } = load('modules/mcp/shared/tool-authz-gate.js');
  const { sessionStore } = load('modules/mcp/internal/session-store.js');
  const { serializeSqljsTransactions } = load('db.js');
  const db = await new DataSource({
    type: 'sqljs', synchronize: true, location: join(directory, 'owner.db'),
    // The vault writes a use log with every change, and keeps sign-in help requests, proposed one-time code keys and payment requests.
    entities: [Account, User, RuntimeHost, ApiKey, Credential, PersonalVaultLogin, PersonalVaultLoginHost, PersonalVaultAccessLog, PersonalVaultHandoff, PersonalVaultOtpProposal,
      PersonalVaultPayment],
  }).initialize();
  serializeSqljsTransactions(db);
  const userId = randomUUID(), accountId = randomUUID(), token = randomUUID();
  const profile = { id: userId, name: 'Synthetic owner', role: 'user', status: 'active',
    resolved_permissions: [], accounts: [{ id: accountId, name: 'Personal', kind: 'personal', owner_user_id: userId }] };
  await db.manager.insert(User, { id: userId, name: profile.name, email: 'owner@example.test', status: 'active' });
  await db.manager.insert(Account, { id: accountId, name: 'Personal', owner_user_id: userId });
  const keys = new ApiKeyService(db.getRepository(ApiKey));
  async function host(name) {
    const id = randomUUID();
    await db.manager.insert(RuntimeHost, { id, name, account_id: accountId, is_active: 1 });
    const { apiKey, raw_key } = await keys.createApiKey({ name, host_id: id, account_id: accountId, scope: 'write' });
    return { id, keyId: apiKey.id, key: raw_key };
  }
  const allowed = await host('Synthetic runtime'), denied = await host('Sibling runtime');
  class FixtureModule {}
  // Agents request logins when their login program runs (with-logins → /api/agent-manager/vault).
  Module({ controllers: [PersonalVaultController, PersonalVaultAgentController, CredentialsAgentEnvController], providers: [
    AgentAuthGuard, { provide: getRepositoryToken(Credential), useValue: db.getRepository(Credential) },
    // A host gets the account's MCP servers in the same answer as its logins; this account has none.
    { provide: getRepositoryToken(load('entities/index.js').AccountMcpServer), useValue: { find: async () => [] } },
    { provide: LogService, useValue: { warn() {} } }, { provide: ApiKeyService, useValue: keys },
    AuthGuard, AccountAccessService, PersonalVaultService, VaultPaymentService, { provide: DataSource, useValue: db },
    // No Runtime Host manager is connected here, so a saved sudo password is stored but never tried.
    { provide: HostSudoService, useValue: new HostSudoService(db, { resolveLiveManagerInstance: () => null }) },
    { provide: AuthService, useValue: { getSessionUser: value => value === token ? profile : null } },
  ] })(FixtureModule);
  const app = await NestFactory.create(FixtureModule, { logger: false, abortOnError: false });
  // Native test agents report session lifecycle here. Only the fixture acknowledges
  // those reports; the credential route above goes through the real host-key guard.
  app.use('/api/agent/sessions', (_req, res) => res.json({ ok: true }));
  await app.listen(0, '127.0.0.1');
  const address = await app.getUrl();
  const sessions = [];
  async function connect(identity) {
    const mcp = new McpServer({ name: 'fixture-site', version: '1' });
    installToolAuthzGate(mcp, db);
    registerSiteAccessTools(mcp, { dataSource: db });
    const client = new Client({ name: 'fixture-agent', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const sid = randomUUID();
    st.sessionId = sid;
    sessionStore.register(sid, st, {}, { source: 'db', scope: 'write', accountId, agentId: identity.id, keyId: identity.keyId });
    await Promise.all([mcp.connect(st), client.connect(ct)]);
    sessions.push({ sid, client, mcp });
    return async (mode = 'logins') => {
      const answer = await client.callTool({ name: 'site_action', arguments: { mode } });
      return answer.isError ? null : JSON.parse(answer.content[0].text);
    };
  }
  const allowedLogins = await connect(allowed), deniedLogins = await connect(denied);
  return { profile, token, address, allowed, denied, allowedLogins, deniedLogins,
    async close() {
      for (const { sid, client, mcp } of sessions) {
        sessionStore.remove(sid);
        await client.close();
        await mcp.close();
      }
      await app.close();
      if (db.isInitialized) await db.destroy();
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}
