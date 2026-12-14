import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const enabled = process.platform === "win32" && process.env.WINDIRSTAT_MCP_E2E === "1";
test("MCP client starts WinDirStat and retrieves VM and model results", { skip: !enabled, timeout: 45_000 }, async t => {
    const fixture = await mkdtemp(join(tmpdir(), "windirstat-mcp-test-"));
    const directory = join(fixture, "Primär");
    const otherRoot = join(fixture, "Zweiter Ordner");
    const smallerRoot = join(directory, "Ordner mit Leerzeichen");
    const model = join(smallerRoot, "Modell, älter.gguf");
    const disk = join(directory, "alte Maschine.vhdx");
    const unrelated = join(directory, "unrelated.bin");
    const otherFile = join(otherRoot, "readme.txt");
    t.after(async () => {
        for (const name of [model, disk, unrelated, otherFile]) await rm(name, { force: true });
        for (const name of [smallerRoot, directory, otherRoot, fixture]) await rmdir(name);
    });
    await mkdir(smallerRoot, { recursive: true });
    await mkdir(otherRoot);
    await writeFile(model, Buffer.alloc(4096));
    await writeFile(disk, Buffer.alloc(16_384));
    await writeFile(unrelated, Buffer.alloc(512));
    await writeFile(otherFile, Buffer.alloc(128));

    const client = new Client({ name: "windirstat-mcp-test", version: "1.0.0" });
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: [fileURLToPath(new URL("./server.mjs", import.meta.url))],
        env: process.env,
    });
    t.after(() => client.close());
    await client.connect(transport);
    assert.equal((await client.listTools()).tools.length, 5);
    const call = async (name, args) => {
        const result = await client.callTool({ name, arguments: args });
        assert.ok(!result.isError, result.content[0]?.text);
        return result.structuredContent;
    };
    const { drives } = await call("list_drives", {});
    assert.ok(drives.some(drive => drive.ready));
    const { scanId, state } = await call("start_scan", { paths: [smallerRoot, directory, otherRoot] });
    assert.equal(state, "preparing");
    let status;
    for (let attempt = 0; attempt < 120; attempt++) {
        status = await call("scan_status", { scanId });
        if (["completed", "failed", "canceled"].includes(status.state)) break;
        await delay(250);
    }
    assert.equal(status.state, "completed", JSON.stringify(status));
    assert.equal(status.paths.length, 2);
    assert.equal(status.filesAnalyzed, 4);
    const vm = await call("scan_results", { scanId, category: "vm" });
    assert.equal(vm.matches, 1);
    assert.equal(vm.entries[0].path, await realpath(disk));
    assert.equal(vm.entries[0].logicalBytes, 16_384);
    assert.equal(vm.nextOffset, null);
    const llm = await call("scan_results", { scanId, category: "llm" });
    assert.equal(llm.matches, 1);
    assert.equal(llm.entries[0].path, await realpath(model));
    const largest = await call("scan_results", { scanId, category: "largest", limit: 1 });
    assert.equal(largest.matches, 4);
    assert.equal(largest.entries[0].path, await realpath(disk));
    assert.equal(largest.nextOffset, 1);

    const second = await call("start_scan", { paths: [directory] });
    status = await call("cancel_scan", { scanId: second.scanId });
    assert.ok(["canceling", "canceled"].includes(status.state));
    for (let attempt = 0; attempt < 40 && status.state !== "canceled"; attempt++) {
        await delay(100);
        status = await call("scan_status", { scanId: second.scanId });
    }
    assert.equal(status.state, "canceled", JSON.stringify(status));
});
