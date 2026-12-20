// Run with Node 22.13+ using node scripts/test_weread_binding_limit.cjs
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const ts = require("typescript");

// Execute the production modules with an in-memory kernel and no plugin writes.
function load(file, dependencies) {
    const source = readFileSync(require.resolve("../src/utils/" + file + ".ts"), "utf8");
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    const result = {};
    new Function("exports", "require", outputText)(result, name => {
        assert.ok(Object.hasOwn(dependencies, name), name);
        return dependencies[name];
    });
    return result;
}

async function run() {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE blocks (id TEXT PRIMARY KEY, type TEXT)");
    const insert = db.prepare("INSERT INTO blocks VALUES (?, ?)");
    const ids = Array.from({ length: 257 }, (_, i) => "doc" + i);
    for (const id of ids) insert.run(id, "d");
    insert.run("quote'id", "p");

    let limit = 64, reads = 0, cap = 64, failAt = 0;
    const batches = [];
    const api = {
        getConf() {
            reads++;
            if (limit === undefined) throw Error("unavailable");
            return { conf: { search: { limit } } };
        },
        sql(stmt) {
            if (stmt.startsWith("SELECT *")) return [{ markdown: 'data-av-id="av"' }];
            batches.push(Number(stmt.match(/ LIMIT (\d+)$/)[1]));
            if (batches.length === failAt) return null;
            return db.prepare(stmt).all().slice(0, cap).reverse();
        },
        getAttributeView: () => ({ av: { keyValues: [] } }),
    };
    const binding = load("readingManagement/noteDocumentBinding", { "@/api": api });
    const validate = binding.validateNoteDocumentBindings;
    const candidates = ids.slice(0, 72);
    for (const [value, count, calls] of [
        [64, 0, 0], [64, 1, 1], [64, 64, 1], [64, 65, 2], [64, 72, 2],
        [1, 257, 257], [32, 257, 9], [256, 257, 2], [1000, 257, 2],
        [undefined, 72, 2], [0, 72, 2], [-1, 72, 2], [1.5, 72, 2],
    ]) {
        limit = value;
        cap = value > 0 && Number.isInteger(value) ? value : 64;
        batches.length = reads = 0;
        const result = await validate(ids.slice(0, count));
        assert.equal(result.size, count);
        assert.ok([...result.values()].every(item => item.state === "bound"));
        assert.equal(reads, Number(count > 1));
        assert.equal(batches.length, calls);
        if (count === 72) assert.deepEqual(batches, [64, 8]);
    }

    limit = 64;
    cap = 2;
    reads = 0;
    const context = binding.createBindingQueryContext();
    const options = { context, strict: true };
    const mixed = ["doc0", "doc1", " doc1 ", "quote'id", "missing", null, ""];
    const result = await validate(mixed, options);
    assert.deepEqual([...result.values()].map(item => item.state), ["bound", "bound", "invalid", "missing"]);
    db.exec("DELETE FROM blocks WHERE id = 'doc0'");
    assert.equal((await validate(mixed, options)).get("doc0").state, "missing");
    assert.equal(reads, 1);
    insert.run("doc0", "d");

    const storage = {
        loadIgnoredBooks: () => [], loadWereadSyncedNotebooks: () => [],
        getIgnoredBookIDSet: () => new Set(), getWereadStorageKey: item => item.bookID,
        loadCustomISBNBooksWithMigration: () => [], findConflictingWereadDocBindings: () => new Set(),
    };
    const deps = {
        "@/api": api, "../../readingManagement/noteDocumentBinding": binding,
        "../../bookHandling/bookDeduplication": { buildBookIdentityRows: () => candidates.map(docBlockID => ({ docBlockID })) },
        "../../bookHandling/isbn": { normalizeISBN: value => value, isValidISBN: Boolean },
        "../wereadSyncStorage": storage,
        "./wereadBookIdentity": { matchWereadBookIdentity: (rows, book) => ({ row: book.isbn ? rows[71] : undefined }) },
    };
    const { detectWereadApiNewSources } = load("weread/api/detectWereadApiNewSources", deps);
    const books = [{ bookID: "existing", isbn: "9787521760330" }, { bookID: "new" }];
    const plugin = { loadData: key => key === "settings.json" ? { bookDatabaseID: "db" } : books };
    cap = 64;
    // Simulate the old unbounded IN query under a kernel result cap.
    const oldRows = db.prepare("SELECT id, type FROM blocks WHERE id IN (" +
        candidates.map(() => "?").join(",") + ") ORDER BY rowid").all(...candidates).slice(0, cap);
    assert.equal(oldRows.some(row => row.id === candidates[71]), false);
    assert.deepEqual((await detectWereadApiNewSources(plugin)).newSources.map(b => b.bookID), ["new"]);
    failAt = batches.length + 2;
    await assert.rejects(detectWereadApiNewSources(plugin), binding.BindingQueryError);
    cap = 1;
    failAt = batches.length + 2;
    await assert.rejects(validate(mixed, options), binding.BindingQueryError);
    const { validateWereadShelfBooks } = load("weread/api/findWereadApiBookTargetDoc", {
        ...deps, "../../bookHandling/bookDatabasePrimaryKey": {}, "../../i18n": {},
    });
    failAt = batches.length + 1;
    const shelf = await validateWereadShelfBooks(plugin, books);
    assert.equal(shelf.verified, false);
    assert.ok(shelf.books.every(item => item.noteDocumentBindingState === "invalid"));
    for (const malformed of [[{}], [{ id: "foreign", type: "d" }], Array(2).fill({ id: "doc0", type: "d" })]) {
        api.sql = () => malformed;
        await assert.rejects(validate(candidates, options), binding.BindingQueryError);
        assert.equal((await validate(candidates)).get("doc0").state, "invalid");
    }
    db.close();
    console.log("Binding limits, verification, source detection and shelf failure tests passed");
}
run().catch(error => { console.error(error); process.exitCode = 1; });
