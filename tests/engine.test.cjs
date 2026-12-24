// Runs the WebAssembly build and cuts the power at every disk operation in every mode.
const assert = require('node:assert');
const createEngine = require('../docs/engine.js');

(async () => {
  const engine = await createEngine();
  const call = (name, arg = '') => JSON.parse(engine.ccall('minidb_call', 'string', ['string', 'string'], [name, String(arg)]));
  const run = (sql) => { const r = call('exec', sql); assert(!r.error, `${sql}: ${r.error}`); return r; };
  const script = (rows) => {
    call('reset');
    run('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, n INTEGER)');
    run('CREATE INDEX n_index ON t (n)');
    for (let i = 0; i < rows; i++) run(`INSERT INTO t VALUES (${i}, 'ş"\\${i}', ${(i * 37) % 101})`);
    run('BEGIN'); run('DELETE FROM t WHERE id < 5'); run('UPDATE t SET n = 7 WHERE id < 9'); run('COMMIT');
    run('BEGIN'); run('DELETE FROM t'); run('ROLLBACK');
  };

  script(40);
  let s = call('state');
  assert.equal(s.trees.length, 2);
  assert(s.trees[0].pages.length > 3, 'the tree should have split');
  assert.equal(s.trees[0].pages.flatMap((p) => p.rows).length, 35);
  assert.equal(s.trees[0].pages.find((p) => p.leaf).rows.at(-1)[1].slice(0, 3), 'ş"\\');
  assert(run('SELECT * FROM t WHERE id = 20').reads.length < run('SELECT * FROM t WHERE name = \'x\'').reads.length);
  assert.match(call('exec', 'SELEC').error, /expected/);

  const first = s.firstOperation, last = first + s.operations.length;
  let crashes = 0;
  for (let cut = s.saved[1].operation; cut <= last; cut++)
    for (const mode of [0, 1, 2]) {
      script(40);
      const r = call('crash', `${cut} ${mode} ${cut}`);
      assert.equal(r.error, '', `cut ${cut}, mode ${mode}`);
      assert.notEqual(r.recovered, -1, `cut ${cut}, mode ${mode}: unknown state`);
      assert.equal(call('state').saved[0].statement, r.recovered);
      crashes++;
    }
  // Long sessions: the log is folded, crashes keep working, the database stays usable.
  script(900);
  s = call('state');
  assert(s.firstOperation > 0 && s.operations.length < 1600);
  for (let i = 0; i < 5; i++) {
    s = call('state');
    const r = call('crash', `${s.firstOperation + s.operations.length - i} 2 ${i}`);
    assert(r.error === '' && r.recovered !== -1);
    run(`INSERT INTO t VALUES (${5000 + i}, 'again', 1)`);
  }
  console.log(`${crashes} crashes survived, all checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
