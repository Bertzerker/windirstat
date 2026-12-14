import assert from "node:assert/strict";
import { mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { analyzeReport, classify, MAX_RESULTS } from "./report.mjs";

test("classifies common VM, WSL and model storage without calling arbitrary .bin files model weights", () => {
    assert.equal(classify("D:\\VirtualBox VMs\\old.vdi").category, "vm");
    assert.match(classify("C:\\Users\\a\\ext4.vhdx").reason, /WSL/);
    assert.match(classify("C:\\backups\\docker_data.vhdx").reason, /Docker/);
    assert.equal(classify("D:\\archive\\old.qcow2.zst").category, "vm");
    assert.equal(classify(`D:\\.ollama\\models\\blobs\\sha256-${"a".repeat(64)}`).category, "llm");
    assert.equal(classify(`E:\\models--org--model\\blobs\\${"b".repeat(40)}`).category, "llm");
    assert.equal(classify("F:\\archive\\Model.Q4.GGUF").category, "llm");
    assert.equal(classify("F:\\archive\\ordinary.bin"), null);
});

test("reads localized CSV, preserves sizes, scopes paths, and retains the largest entries", async t => {
    const directory = await mkdtemp(join(tmpdir(), "windirstat-csv-test-"));
    const csv = join(directory, "scan.csv");
    t.after(async () => { await rm(csv, { force: true }); await rmdir(directory); });

    const row = (name, logical, physical, flags = "00000008") =>
        `"${name}",0,0,${logical},${physical},"A",2026-03-20T12:30:01Z,0x${flags},0x0000000000000001`;
    const root = "D:\\Alte Dateien";
    const rows = [
        '\uFEFF"Name","Dateien","Ordner","Logische Größe","Physische Größe","Attribute","Änderung","WinDirStat Attribute","Index"',
        row(root, 20, 10, "10004004"),
        row(root + "\\Leer.gguf", 0, 0, "00000004"),
        row(root + "\\Maschine, älter.vhdx", 4_000_000_000, 1024),
        row(root + "\\Modell.gguf", 2048, ""),
        row(root + " heute\\anderes.vhdx", 1, 1),
        ...Array.from({ length: MAX_RESULTS * 3 }, (_, i) => row(root + `\\${i}.txt`, i, i)),
    ];
    await writeFile(csv, rows.join("\r\n"), "utf8");
    const result = await analyzeReport(csv, [root]);
    assert.equal(result.incomplete, true);
    assert.equal(result.fileCount, MAX_RESULTS * 3 + 2);
    assert.equal(result.buckets.vm.matches, 1);
    assert.deepEqual(result.buckets.vm.files[0], {
        path: root + "\\Maschine, älter.vhdx", logicalBytes: 4_000_000_000, allocatedBytes: 1024,
        lastChange: "2026-03-20T12:30:01Z", reason: "VM disk, appliance or snapshot file extension",
    });
    assert.equal(result.buckets.llm.matches, 1);
    assert.equal(result.buckets.llm.files[0].allocatedBytes, null);
    assert.equal(result.buckets.largest.files[0].path, root + "\\Modell.gguf");
    assert.equal(result.buckets.largest.files.length, MAX_RESULTS);
    await assert.rejects(analyzeReport(csv, ["D:\\missing"]), /every requested root/);
    await writeFile(csv, rows.join("\r\n") + '\r\n"truncated');
    await assert.rejects(analyzeReport(csv, [root]), /Invalid WinDirStat scan CSV/);
});
