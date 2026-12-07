import assert from 'node:assert/strict';
import {installProfessionalPlannerFixture} from './warehouse-planner-fixture.mjs';
const db=new URL(process.env.DATABASE_URL);
assert.equal(db.hostname,'127.0.0.1');
assert.equal(db.port,'54329');
assert.equal(db.pathname,'/book_staging');
await installProfessionalPlannerFixture();
