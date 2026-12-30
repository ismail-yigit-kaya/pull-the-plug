# Pull the Plug

**Crash a real database in your browser, then watch it recover.**

### [Open the live demo](https://ismail-yigit-kaya.github.io/pull-the-plug/)

![A B+ tree page splits, a transaction changes pages in memory, the power is cut, and the database recovers](docs/demo.gif)

Type SQL and see what the database does with it. Nothing to install, and nothing leaves your browser.

- **Watch the B+ tree grow.** Insert rows until a page splits. Click any page to see what is stored in it.
- **See what an index saves.** Run the same query with and without one, and compare the pages it reads.
- **Follow a transaction.** Colors show which pages are only in memory, only in the log, or safely in the data file.
- **Cut the power at any moment.** Every disk operation is on a timeline. Pick one, pull the plug, and see which log records recovery applies and which it throws away.

## Who is this for?

Anyone learning how databases work, and anyone teaching it. The page opens with four short experiments you can run in class or on your own:

| Experiment | What it shows |
|---|---|
| Split a page | How a B+ tree grows when a page is full |
| Index or full scan | Why an index lets a query read fewer pages |
| Change your mind | What a transaction changes before `COMMIT` or `ROLLBACK` |
| Cut the power | How a write-ahead log protects committed data |

Teaching or studying databases and missing something? [Open an issue](https://github.com/ismail-yigit-kaya/pull-the-plug/issues) and tell me what to add.

## Is it a real database?

Yes, a small one. The engine is [MiniDB](https://github.com/ismail-yigit-kaya/minidb), a SQL database written from scratch in C++20 and compiled to WebAssembly. It has a SQL parser, a planner, B+ tree tables and indexes, transactions and a write-ahead log.

The disk is simulated, because a web page cannot cut your power. It records each write, truncate and sync. After a crash, synced operations survive, and you choose what happens to the rest: all lost, all kept, or partly written in random 512-byte sectors. The engine's normal recovery code then runs on what is left.

The page compares the recovered content with the states that were committed before the crash. If it ever says "You found a bug!", please [open an issue](https://github.com/ismail-yigit-kaya/pull-the-plug/issues).

## SQL to try

```sql
CREATE TABLE books (id INTEGER PRIMARY KEY, title TEXT, year INTEGER);
INSERT INTO books VALUES (1, 'Dune', 1965), (2, 'Neuromancer', 1984);
CREATE INDEX by_year ON books (year);
EXPLAIN SELECT * FROM books WHERE year > 1970;
```

"Copy link" puts your SQL in a link you can share. The [MiniDB README](https://github.com/ismail-yigit-kaya/minidb#readme) lists the supported SQL.

## Build it yourself

You need [Emscripten](https://emscripten.org/docs/getting_started/downloads.html), Node.js and Python.

```sh
sh build.sh                       # writes docs/engine.js and docs/engine.wasm
node tests/engine.test.cjs        # cuts the power at every disk operation of a test script
python -m http.server -d docs     # open http://localhost:8000
```

| Folder | Content |
|---|---|
| `engine/` | MiniDB, plus small hooks that expose page states and log records |
| `web/api.cpp` | The simulated disk and the bridge to JavaScript |
| `docs/` | The website: plain HTML, CSS and JavaScript, no framework |

## Differences from a production database

- Pages are 512 bytes instead of the 4096 that MiniDB normally uses, so trees split after a few rows.
- There is one connection, so you will not see locking or concurrent transactions.
- The simulated disk is a model. Real drives can fail in other ways, for example by losing data that was already synced.

## Licence

[MIT](LICENSE)
