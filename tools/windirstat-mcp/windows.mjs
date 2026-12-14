import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, copyFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const windowsPath = path.win32;

async function powershell(script, extraEnv = {}, signal) {
    if (process.platform !== "win32") throw new Error("WinDirStat requires Windows.");
    const executable = path.join(process.env.SystemRoot ?? "C:\\Windows",
        "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const command = Buffer.from(
        "$ErrorActionPreference = 'Stop'\n[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n" + script,
        "utf16le",
    ).toString("base64");
    const { stdout } = await execFileAsync(executable,
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", command],
        { windowsHide: true, timeout: 20_000, signal, env: { ...process.env, ...extraEnv } });
    return JSON.parse(stdout);
}

export async function listDrives(signal) {
    return powershell(String.raw`
        $disks = foreach ($disk in [IO.DriveInfo]::GetDrives()) {
            if ($disk.DriveType -notin @('Fixed', 'Removable')) { continue }
            $ready = $disk.IsReady
            $total = $free = $null
            if ($ready) {
                try {
                    $total = $disk.TotalSize
                    $free = $disk.AvailableFreeSpace
                } catch [System.IO.IOException] { $ready = $false }
                  catch [System.UnauthorizedAccessException] { $ready = $false }
            }
            [pscustomobject]@{
                path = $disk.Name
                type = $disk.DriveType.ToString().ToLowerInvariant()
                ready = $ready
                totalBytes = $total
                freeBytes = $free
            }
        }
        ConvertTo-Json -InputObject @($disks | Where-Object { $_ -ne $null }) -Compress
    `, {}, signal);
}

export function normalizeLocalPath(input) {
    if (!/^[a-z]:[\\/]/i.test(input) || /[\u0000-\u001f:"<>|?*]/.test(input.slice(2))) {
        throw new Error("Use an absolute local path such as C:\\ or D:\\VMs.");
    }
    const normalized = windowsPath.normalize(input);
    const root = windowsPath.parse(normalized).root;
    return normalized.length === root.length ? normalized : normalized.replace(/\\+$/, "");
}

export function pathKey(name) {
    return name.replace(/\\+$/, "").toLowerCase();
}

export function withinRoot(name, root) {
    const key = pathKey(name);
    const rootKey = pathKey(root);
    return key === rootKey || key.startsWith(rootKey + "\\");
}

export async function resolveTargets(paths, signal) {
    const ready = new Set((await listDrives(signal)).filter(disk => disk.ready).map(disk => pathKey(disk.path)));
    let targets = [];
    for (const input of paths) {
        signal?.throwIfAborted();
        const name = normalizeLocalPath(input);
        if (!ready.has(pathKey(windowsPath.parse(name).root))) {
            throw new Error(`The source drive is unavailable or is not a local fixed or removable drive: ${name}`);
        }
        // A selected junction may resolve to another local volume. Use its actual scope.
        const resolved = normalizeLocalPath(await realpath(name));
        if (!ready.has(pathKey(windowsPath.parse(resolved).root)) || !(await stat(resolved)).isDirectory()) {
            throw new Error(`The source must resolve to a directory on a ready local drive: ${name}`);
        }
        if (!targets.some(root => withinRoot(resolved, root))) {
            targets = [...targets.filter(root => !withinRoot(root, resolved)), resolved];
        }
    }
    return targets;
}

export async function resolveEngine(signal) {
    const override = process.env.WINDIRSTAT_EXE;
    const systemDrive = windowsPath.parse(process.env.SystemRoot ?? "C:\\Windows").root;
    const programs = [
        process.env.ProgramW6432,
        process.env.ProgramFiles ?? windowsPath.join(systemDrive, "Program Files"),
        process.env["ProgramFiles(x86)"] ?? windowsPath.join(systemDrive, "Program Files (x86)"),
    ];
    const candidates = override ? [normalizeLocalPath(override)] : [...new Set(programs)]
        .filter(Boolean).map(folder => path.join(folder, "WinDirStat", "WinDirStat.exe"));

    for (const executable of candidates) {
        try {
            await access(executable, constants.R_OK);
        } catch (error) {
            if (override || error.code !== "ENOENT") throw error;
            continue;
        }
        const version = await powershell(String.raw`
            $item = Get-Item -LiteralPath $env:WINDIRSTAT_MCP_VERSION_FILE
            $v = $item.VersionInfo
            [pscustomobject]@{
                product = $v.ProductName
                major = $v.FileMajorPart
                minor = $v.FileMinorPart
                version = $v.FileVersion
            } | ConvertTo-Json -Compress
        `, { WINDIRSTAT_MCP_VERSION_FILE: executable }, signal);
        if (version.product !== "WinDirStat" || version.major !== 2 || version.minor < 5) {
            throw new Error("Use an official WinDirStat 2.x executable, version 2.5.0 or later.");
        }
        return { executable, version: version.version, exportFlag: version.minor === 5 ? "/SaveToCsv" : "/SaveTo" };
    }
    throw new Error("WinDirStat was not found. Install WinDirStat 2.5+ or set WINDIRSTAT_EXE to its full path.");
}

export async function prepareEngine(engine, directory) {
    const executable = path.join(directory, "WinDirStat.exe");
    await copyFile(engine.executable, executable, constants.COPYFILE_EXCL);
    // Both supported CLI generations load a sibling INI ahead of their GUI user settings.
    await writeFile(path.join(directory, "WinDirStat.ini"), [
        "[Options]",
        "AutoElevate=0",
        "ShowElevationPrompt=0",
        "ExcludeJunctions=1",
        "ExcludeSymbolicLinksDirectory=1",
        "ExcludeSymbolicLinksFile=1",
        "ExcludeVolumeMountPoints=1",
        "ScanWslDisks=0",
        "",
    ].join("\r\n"), { flag: "wx" });
    return { ...engine, executable };
}

export async function exportScan(engine, report, target, signal) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        const child = spawn(engine.executable, [engine.exportFlag, report, target], {
            cwd: path.dirname(report), windowsHide: true, stdio: "ignore",
        });
        const abort = () => child.kill();
        let spawnError;
        signal.addEventListener("abort", abort, { once: true });
        child.once("error", error => { spawnError = error; });
        child.once("close", code => {
            signal.removeEventListener("abort", abort);
            if (signal.aborted) reject(signal.reason);
            else if (spawnError) reject(spawnError);
            else if (code !== 0 && code !== 1) reject(new Error(`WinDirStat exited with code ${code}.`));
            else resolve(code);
        });
    });
}
