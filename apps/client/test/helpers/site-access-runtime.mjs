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
import helmet from 'helmet';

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
    files: ['modules/site-access/site-access.controller.ts', 'modules/site-access/personal-vault.controller.ts', 'modules/credentials/credentials-agent-env.controller.ts', 'modules/mcp/tools/site-access-tools.ts',
      'modules/mcp/shared/tool-authz-gate.ts', 'common/security-headers.ts']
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
  const { Account, User, RuntimeHost, ApiKey, Credential, PersonalVaultLogin, SiteAccessEnrollment, SiteActionGrant, SiteTypingRequest } = load('entities/index.js');
  const { CredentialsAgentEnvController } = load('modules/credentials/credentials-agent-env.controller.js');
  const { AgentAuthGuard } = load('common/guards/agent-auth.guard.js');
  const { ApiKeyService } = load('services/api-key.service.js');
  const { LogService } = load('services/log.service.js');
  const { SiteAccessController } = load('modules/site-access/site-access.controller.js');
  const { PersonalVaultController } = load('modules/site-access/personal-vault.controller.js');
  const { PersonalVaultService } = load('modules/site-access/personal-vault.service.js');
  const { SiteAccessService } = load('modules/site-access/site-access.service.js');
  const { AccountAccessService } = load('services/account-access.service.js');
  const { AuthService } = load('services/auth.service.js');
  const { AuthGuard } = load('common/guards/auth.guard.js');
  const { registerSiteAccessTools } = load('modules/mcp/tools/site-access-tools.js');
  const { installToolAuthzGate } = load('modules/mcp/shared/tool-authz-gate.js');
  const { sessionStore } = load('modules/mcp/internal/session-store.js');
  const { serializeSqljsTransactions } = load('db.js');
  const { CSP_DIRECTIVES, isSiteProviderWorker, SITE_PROVIDER_CSP } = load('common/security-headers.js');
  const db = await new DataSource({
    type: 'sqljs', synchronize: true, location: join(directory, 'owner.db'),
    entities: [Account, User, RuntimeHost, ApiKey, Credential, PersonalVaultLogin, SiteAccessEnrollment, SiteActionGrant, SiteTypingRequest],
  }).initialize();
  serializeSqljsTransactions(db);
  const userId = randomUUID(), accountId = randomUUID(), keyId = randomUUID(), hostId = randomUUID(), sid = randomUUID();
  const runtimeIdentity = 'rt-0123456789abcdef';
  const profile = { id: userId, name: 'Synthetic owner', role: 'user', status: 'active',
    resolved_permissions: [], accounts: [{ id: accountId, name: 'Personal', kind: 'personal', owner_user_id: userId }] };
  await db.manager.insert(User, { id: userId, name: profile.name, email: 'owner@example.test', status: 'active' });
  await db.manager.insert(Account, { id: accountId, name: 'Personal', owner_user_id: userId });
  await db.manager.insert(RuntimeHost, { id: hostId, name: 'Synthetic runtime', account_id: accountId, is_active: 1 });
  await db.manager.insert(ApiKey, { id: keyId, key: randomUUID(), name: 'runtime:fixture:' + runtimeIdentity,
    host_id: hostId, account_id: accountId, scope: 'full', is_active: 1 });
  const token = randomUUID(), managerKey = randomUUID();
  const password = 'synthetic AWB test password';
  class FixtureModule {}
  Module({ controllers: [SiteAccessController, PersonalVaultController, CredentialsAgentEnvController], providers: [
    AgentAuthGuard, { provide: getRepositoryToken(Credential), useValue: db.getRepository(Credential) },
    { provide: LogService, useValue: { warn() {} } },
    { provide: ApiKeyService, useValue: { validateApiKey: async raw =>
      raw === managerKey ? { valid: true, apiKey: await db.manager.findOneByOrFail(ApiKey, { id: keyId }) } : { valid: false } } },
    AuthGuard, AccountAccessService, SiteAccessService, PersonalVaultService, { provide: DataSource, useValue: db },
    { provide: AuthService, useValue: {
      getSessionUser: value => value === token ? profile : null,
      verifyUserPassword: (id, value) => id === userId && value === password,
    } },
  ] })(FixtureModule);
  const app = await NestFactory.create(FixtureModule, { logger: false, abortOnError: false });
  await app.listen(0, '127.0.0.1');
  const address = await app.getUrl();
  const mcp = new McpServer({ name: 'synthetic-site-runtime', version: '1' });
  installToolAuthzGate(mcp, db);
  registerSiteAccessTools(mcp, { dataSource: db });
  const client = new Client({ name: 'synthetic-runtime-client', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  serverTransport.sessionId = sid;
  sessionStore.register(sid, serverTransport, {}, {
    source: 'db', scope: 'full', accountId, agentId: hostId, keyId, runtimeKey: runtimeIdentity,
  });
  await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)]);
  let pageCsp;
  helmet.contentSecurityPolicy({ useDefaults: true, directives: CSP_DIRECTIVES })({}, {
    setHeader: (_name, value) => { pageCsp = value; },
  }, () => {});
  return {
    profile, password, token, keyId, managerKey, address, pageCsp, isSiteProviderWorker, workerCsp: SITE_PROVIDER_CSP,
    async call(mode, id) {
      const answer = await client.callTool({ name: 'site_action', arguments: id ? { mode, id } : { mode } });
      return answer.isError ? null : JSON.parse(answer.content[0].text);
    },
    // The Runtime Host side of typing a vault login, as its manager calls it.
    typing: {
      request: input => app.get(SiteAccessService).requestTyping({ accountId, hostId }, input),
      collect: id => app.get(SiteAccessService).collectTyping({ accountId, hostId }, id),
      report: (id, outcome) => app.get(SiteAccessService).reportTyping({ accountId, hostId }, id, outcome),
    },
    async expire(id) { await db.manager.update(SiteActionGrant, id, { expires_at: new Date(0) }); },
    async close() {
      sessionStore.remove(sid);
      await client.close();
      await mcp.close();
      await app.close();
      if (db.isInitialized) await db.destroy();
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}
