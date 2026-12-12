/**
 * Unit tests for the pure mapping in scripts/backfill/store-hours.mjs.
 * Run: node --test scripts/backfill/__tests__/store-hours.test.mjs
 * Importing the script never runs its CLI (main is guarded), and nothing here
 * touches a Firebase project.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertProjectAllowed,
  deriveStoreHours,
  parseTimeMinutes,
} from '../store-hours.mjs';

const ACTIVE_BRANCH_12H = { active: true, operatingHours: { open: '11:00 AM', close: '11:30 PM' } };

test('derives hours verbatim from an active linked branch (12-hour)', () => {
  assert.deepEqual(
    deriveStoreHours({ partnerBranchId: 'br_1' }, ACTIVE_BRANCH_12H),
    { action: 'apply', branchId: 'br_1', hours: { open: '11:00 AM', close: '11:30 PM' } },
  );
});

test('derives 24-hour operatingHours, linked via legacy branchId field', () => {
  assert.deepEqual(
    deriveStoreHours({ branchId: 'br_2' }, { active: true, operatingHours: { open: '08:00', close: '23:00' } }),
    { action: 'apply', branchId: 'br_2', hours: { open: '08:00', close: '23:00' } },
  );
});

test('status:"active" alone counts as active; blank existing hours object is fillable', () => {
  const decision = deriveStoreHours(
    { partnerBranchId: 'br_3', hours: {} },
    { status: 'active', operatingHours: { open: '9:00', close: '22:00' } },
  );
  assert.equal(decision.action, 'apply');
  assert.deepEqual(decision.hours, { open: '9:00', close: '22:00' });
});

test('never overwrites valid or invalid existing hours', () => {
  assert.equal(
    deriveStoreHours({ partnerBranchId: 'br_1', hours: { open: '08:00', close: '22:00' } }, ACTIVE_BRANCH_12H).reason,
    'already_has_hours',
  );
  const invalid = deriveStoreHours({ partnerBranchId: 'br_1', hours: { open: 'noon-ish', close: '22:00' } }, ACTIVE_BRANCH_12H);
  assert.equal(invalid.action, 'skip');
  assert.equal(invalid.reason, 'existing_hours_invalid_never_overwrite');
});

test('skips when there is no trustworthy branch source', () => {
  assert.equal(deriveStoreHours({}, ACTIVE_BRANCH_12H).reason, 'no_linked_branch');
  assert.equal(deriveStoreHours({ partnerBranchId: 'br_missing' }, null).reason, 'linked_branch_not_found');
  assert.equal(
    deriveStoreHours({ partnerBranchId: 'br_1' }, { active: true }).reason,
    'branch_has_no_operating_hours',
  );
});

test('skips inactive, contradictory and unproven branches', () => {
  const operatingHours = { open: '11:00 AM', close: '11:30 PM' };
  assert.equal(
    deriveStoreHours({ partnerBranchId: 'b' }, { active: false, operatingHours }).reason,
    'branch_not_active',
  );
  assert.equal(
    deriveStoreHours({ partnerBranchId: 'b' }, { active: true, status: 'closed', operatingHours }).reason,
    'branch_not_active',
  );
  assert.equal(
    deriveStoreHours({ partnerBranchId: 'b' }, { operatingHours }).reason,
    'branch_activity_unproven',
  );
});

test('skips unparseable or degenerate operatingHours instead of inventing times', () => {
  assert.equal(
    deriveStoreHours({ partnerBranchId: 'b' }, { active: true, operatingHours: { open: 'noon-ish', close: '11:30 PM' } }).reason,
    'branch_operating_hours_unparseable',
  );
  // Same instant in both notations is a degenerate window, not 24-hour opening.
  assert.equal(
    deriveStoreHours({ partnerBranchId: 'b' }, { active: true, operatingHours: { open: '11:00 AM', close: '11:00' } }).reason,
    'branch_operating_hours_unparseable',
  );
});

test('parseTimeMinutes mirrors the app parser ranges', () => {
  assert.equal(parseTimeMinutes('11:00 AM'), 660);
  assert.equal(parseTimeMinutes('23:30'), 1410);
  assert.equal(parseTimeMinutes('8'), 480);
  assert.equal(parseTimeMinutes('13:00 PM'), null);
  assert.equal(parseTimeMinutes('24:00'), null);
  assert.equal(parseTimeMinutes('11:60'), null);
  assert.equal(parseTimeMinutes(660), null);
});

test('project allowlist: staging only unless ALLOW_PRODUCTION=1', () => {
  assert.equal(assertProjectAllowed('burgonomics-7faa8', {}), 'staging');
  assert.throws(() => assertProjectAllowed('burgonomics-prod', {}), /ALLOW_PRODUCTION/);
  assert.equal(assertProjectAllowed('burgonomics-prod', { ALLOW_PRODUCTION: '1' }), 'production');
  assert.throws(() => assertProjectAllowed('some-other-project', { ALLOW_PRODUCTION: '1' }), /non-allowlisted/);
  assert.throws(() => assertProjectAllowed(undefined, {}), /--project/);
});
