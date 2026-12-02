#!/usr/bin/env node
// Proposed authorization protocol for brokered site access. Run with Node.
// Synthetic finite matrix plus lifecycle traces, not production enforcement or a crypto test.
// Identities, an independently verified step-up, time and exact provider origin are
// trusted inputs to this model. Never derive those facts from an agent's request body.
import assert from 'node:assert/strict';

const owner = { owner: 'owner-a', account: 'account-a' };
const binding = {
  ...owner, agent: 'agent-a', host: 'host-a', runtimeKeyId: 'key-instance-a',
  site: 'site-a', origin: 'https://site-a.invalid', connectionId: 'login-a',
};
const callerFields = ['owner', 'account', 'agent', 'host', 'runtimeKeyId'];
const requestFields = ['site', 'origin', 'connectionId', 'operation'];
const grantFields = [...callerFields, ...requestFields];
const changedBytes = '{"display":"compact"}';
const agent = { ...binding, kind: 'bound-agent' };

function initialState() {
  return { now: 0, enabled: false, generation: 0, serial: 0, spentProofs: new Set(), grants: new Map(), approvals: new Map() };
}

// Each invocation represents a new, independently verified owner ceremony for one
// named action. Verification and enrollment are outside the model.
function ownerEvent(purpose, state, ...details) {
  return { ...owner, kind: 'verified-owner', id: Symbol(), generation: state.generation, purpose, details, expiresAt: state.now + 2 };
}

function takeOwnerEvent(state, event, purpose, ...details) {
  if (state.spentProofs.has(event.id) || event.kind !== 'verified-owner' || event.owner !== owner.owner
    || event.account !== owner.account || event.generation !== state.generation || event.purpose !== purpose || state.now >= event.expiresAt
    || event.details.length !== details.length || details.some((value, index) => value !== event.details[index])) return false;
  state.spentProofs.add(event.id);
  return true;
}

function activate(state, event) {
  if (!takeOwnerEvent(state, event, 'activate')) return false;
  state.enabled = true;
  return true;
}

// The ceremony records a snapshot of the target displayed to the owner.
function grantEvent(state, target) {
  return ownerEvent('grant', state, ...grantFields.map(field => target[field]));
}

// Targets represent resolved records; runtimeKeyId is the instance identifier, never
// the key material. Grant and approval handles never reset on disable or revoke.
function issue(state, event, target) {
  if (!state.enabled || target.owner !== owner.owner || target.account !== owner.account
    || !['read', 'change'].includes(target.operation) || !grantFields.every(field => typeof target[field] === 'string' && target[field].length)
    || !takeOwnerEvent(state, event, 'grant', ...grantFields.map(field => target[field]))) return null;
  const id = ++state.serial;
  state.grants.set(id, { ...target, expiresAt: state.now + 10 });
  return id;
}

function approve(state, event, grantId, payload) {
  const grant = state.grants.get(grantId);
  if (!state.enabled || grant?.operation !== 'change' || state.now >= grant.expiresAt
    || typeof payload !== 'string' || !payload.length || !takeOwnerEvent(state, event, 'approve', grantId, payload)) return null;
  const id = ++state.serial;
  state.approvals.set(id, { grantId, payload, expiresAt: state.now + 3 });
  return id;
}

function revoke(state, grantId) {
  state.grants.delete(grantId);
  for (const [id, approval] of state.approvals) {
    if (approval.grantId === grantId) state.approvals.delete(id);
  }
}

function disable(state) {
  state.enabled = false;
  state.generation++;
  state.grants.clear();
  state.approvals.clear();
}

function redeem(state, grantId, caller, request, approvalId) {
  const grant = state.grants.get(grantId);
  if (!state.enabled || !grant || state.now >= grant.expiresAt || caller.kind !== 'bound-agent') return false;
  for (const key of callerFields) if (caller[key] !== grant[key]) return false;
  for (const key of requestFields) if (request[key] !== grant[key]) return false;
  if (grant.operation === 'change') {
    const approval = state.approvals.get(approvalId);
    if (!approval || approval.grantId !== grantId || approval.payload !== request.payload
      || state.now >= approval.expiresAt) return false;
  } else if (request.payload !== '') return false;
  revoke(state, grantId); // One atomic model transition, before any simulated side effect.
  return true;
}

function fixture(operation, scope = binding) {
  const state = initialState();
  activate(state, ownerEvent('activate', state));
  const target = { ...scope, operation };
  const id = issue(state, grantEvent(state, target), target);
  const payload = operation === 'change' ? changedBytes : '';
  const approval = operation === 'change' ? approve(state, ownerEvent('approve', state, id, payload), id, payload) : null;
  return { state, id, approval, request: { site: scope.site, origin: scope.origin, connectionId: scope.connectionId, operation, payload } };
}

// Each axis starts with its sole matching value. Enumerate the Cartesian product.
function* choices(axes, values = {}, matched = true) {
  if (!axes.length) { yield { values, matched }; return; }
  const [[key, options], ...rest] = axes;
  for (const [index, value] of options.entries()) {
    yield* choices(rest, { ...values, [key]: value }, matched && index === 0);
  }
}

let matrixCases = 0;
let allowed = 0;
for (const operation of ['read', 'change']) {
  const axes = Object.entries({
    owner: [owner.owner, 'owner-b'], account: [owner.account, 'account-b'],
    agent: [agent.agent, 'agent-b'], host: [agent.host, 'host-b'],
    runtimeKeyId: [binding.runtimeKeyId, 'key-instance-b'],
    kind: ['bound-agent', 'owner-session'], site: [binding.site, 'site-b'],
    connectionId: [binding.connectionId, 'login-b'],
    origin: [binding.origin, 'http://site-a.invalid', 'https://site-a.invalid:444',
      'https://sub.site-a.invalid', 'https://site-a.invalid.other.invalid'],
    operation: [operation, operation === 'read' ? 'change' : 'read'],
    payload: [operation === 'read' ? '' : changedBytes, '{"display":"full"}'],
  });
  for (const { values, matched } of choices(axes)) {
    const { state, id, approval } = fixture(operation);
    const result = redeem(state, id, values, values, approval);
    assert.equal(result, matched, JSON.stringify({ operation, values }));
    matrixCases++;
    if (result) allowed++;
  }
}

let transitions = 0;
function check(actual, expected, description) {
  assert.equal(actual, expected, description);
  transitions++;
}

const off = initialState();
const readTarget = { ...binding, operation: 'read' };
const changeTarget = { ...binding, operation: 'change' };
check(off.enabled, false, 'default off');
check(issue(off, grantEvent(off, changeTarget), changeTarget), null, 'grant while disabled');
const validOwner = ownerEvent('activate', off);
for (const alteration of [
  { kind: 'owner-session' }, { kind: 'bound-agent' }, { owner: 'owner-b' },
  { account: 'account-b' }, { expiresAt: off.now }, { purpose: 'approve' },
]) check(activate(off, { ...validOwner, ...alteration }), false, 'activation needs fresh owner proof for this action');
check(off.enabled, false, 'failed attempts cannot enable');
check(activate(off, validOwner), true, 'valid activation');
const pendingActivation = ownerEvent('activate', off);
disable(off);
check(activate(off, validOwner), false, 'used activation proof cannot enable again');
check(activate(off, pendingActivation), false, 'disable invalidates pre-existing activation proof');
check(activate(off, ownerEvent('activate', off)), true, 'new owner proof can enable');
for (const kind of ['owner-session', 'bound-agent']) {
  check(issue(off, { ...grantEvent(off, readTarget), kind }, readTarget), null, 'ordinary bearer cannot issue grants');
}
const consent = grantEvent(off, readTarget);
for (const [field, other] of Object.entries({
  owner: 'owner-b', account: 'account-b', site: 'site-b', origin: 'https://site-b.invalid',
  connectionId: 'login-b', agent: 'agent-b', host: 'host-b', runtimeKeyId: 'key-instance-b', operation: 'change',
})) check(issue(off, consent, { ...readTarget, [field]: other }), null, `grant ceremony cannot switch ${field}`);
check(typeof issue(off, consent, readTarget), 'number', 'grant issued for exact confirmed target');
check(issue(off, consent, readTarget), null, 'grant ceremony is single-use');

// Both provider logins share an origin; both key instances share an agent and host.
const secondScope = { ...binding, connectionId: 'login-b', runtimeKeyId: 'key-instance-b' };
const alternate = fixture('change', secondScope);
const secondAgent = { ...agent, runtimeKeyId: secondScope.runtimeKeyId };
check(redeem(alternate.state, alternate.id, agent, alternate.request, alternate.approval), false, 'sibling key cannot use second login');
check(redeem(alternate.state, alternate.id, secondAgent, { ...alternate.request, connectionId: binding.connectionId },
  alternate.approval), false, 'sibling login is a different target at the same origin');
check(redeem(alternate.state, alternate.id, secondAgent, alternate.request, alternate.approval), true, 'confirmed alternate target works');
const read = fixture('read');
check(redeem(read.state, read.id, agent, read.request, null), true, 'read can run once');
check(redeem(read.state, read.id, agent, read.request, null), false, 'consumed read grant cannot replay');

const change = fixture('change');
const { state, id, request, approval } = change;
check(redeem(state, id, agent, request, null), false, 'change requires independent approval');
for (const alteration of [
  { kind: 'owner-session' }, { kind: 'bound-agent' }, { owner: 'owner-b' },
  { account: 'account-b' }, { expiresAt: state.now }, { purpose: 'activate' },
]) check(approve(state, { ...ownerEvent('approve', state, id, changedBytes), ...alteration }, id, changedBytes), null, 'unqualified approval');
const sibling = issue(state, grantEvent(state, changeTarget), changeTarget);
const signoff = ownerEvent('approve', state, id, changedBytes);
check(approve(state, signoff, sibling, changedBytes), null, 'owner signoff bound to exact grant');
check(approve(state, signoff, id, '{"display":"full"}'), null, 'owner signoff bound to exact payload');
check(typeof approve(state, signoff, id, changedBytes), 'number', 'matching signoff can mint approval');
check(approve(state, signoff, id, changedBytes), null, 'one signoff cannot mint twice');
check(redeem(state, sibling, agent, request, approval), false, 'approval cannot move to a sibling grant');
check(redeem(state, id, agent, request, approval), true, 'owner-approved exact payload');
check(redeem(state, id, agent, request, approval), false, 'consumed pair cannot replay');
check(approve(state, ownerEvent('approve', state, id, changedBytes), id, changedBytes), null, 'spent grant cannot be approved again');

for (const operation of ['read', 'change']) {
  const item = fixture(operation);
  const use = () => redeem(item.state, item.id, agent, item.request, item.approval);
  if (operation === 'change') {
    item.state.now = 3;
    check(use(), false, 'approval expires at boundary even before grant expiry');
    item.state.now = 9;
    item.approval = approve(item.state, ownerEvent('approve', item.state, item.id, changedBytes), item.id, changedBytes);
    check(typeof item.approval, 'number', 'still-live grant may receive fresh approval');
  }
  item.state.now = 10;
  check(use(), false, 'expired grant denied');
  check(approve(item.state, ownerEvent('approve', item.state, item.id, changedBytes), item.id, changedBytes), null, 'expired grant cannot be approved');
}

for (const reset of ['revoke', 'disable']) {
  const { state, id, approval, request } = fixture('change');
  if (reset === 'revoke') revoke(state, id);
  else disable(state);
  check(redeem(state, id, agent, request, approval), false, 'revoked immediately');
  check(activate(state, ownerEvent('activate', state)), true, 'fresh activation');
  check(redeem(state, id, agent, request, approval), false, 'old grant stays dead after reactivation');
  const replacement = issue(state, grantEvent(state, changeTarget), changeTarget);
  check(redeem(state, replacement, agent, request, approval), false, 'pending approval cannot revive');
  const fresh = approve(state, ownerEvent('approve', state, replacement, changedBytes), replacement, changedBytes);
  check(redeem(state, replacement, agent, request, fresh), true, 'only fresh grant and approval work');
}

console.log(`PASS — ${matrixCases} synthetic scope cases (${allowed} allowed), ${transitions} lifecycle checks.`);
