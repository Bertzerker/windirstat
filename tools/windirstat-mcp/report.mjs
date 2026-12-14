import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { win32 as path } from "node:path";
import { pathKey, withinRoot } from "./windows.mjs";

export const MAX_RESULTS = 200;
export const CATEGORIES = ["vm", "llm", "largest"];

const diskImages = /\.(?:vhdx?|avhdx?|vhds|vdi|vmdk|qcow2?|qed|hdd|vpc|vboximg|vmsd|vmsn|vmss|vmem|vmrs|ova)$/;
const vmLocations = /(?:^|\\)(?:virtualbox vms|hyper-v|vmware|virtual machines|qemu|parallels|libvirt|\.vagrant)(?:\\|$)/;
const modelLocations = /(?:^|\\)(?:\.ollama|ollama|huggingface|lm studio|\.lmstudio|comfyui|text-generation-webui|checkpoints|model_weights)(?:\\|$)/;
const modelFormats = /\.(?:gguf|ggml|ggmf|ggjt|safetensors)$/;

export function classify(filePath) {
    const name = filePath.toLowerCase();
    const base = path.basename(name);
    if (diskImages.test(name.replace(/\.(?:gz|zst|xz|bz2)$/, ""))) {
        let reason = "VM disk, appliance or snapshot file extension";
        if (/(?:^|\\)docker(?:desktop)?(?:\\|$)/.test(name) || base === "docker_data.vhdx") {
            reason = "Virtual disk in a Docker location or with a Docker disk name";
        } else if (/(?:^|\\)(?:wsl|lxss)(?:\\|$)/.test(name) || base === "ext4.vhdx") {
            reason = "Virtual disk in a WSL location or with a typical WSL disk name";
        }
        return { category: "vm", reason };
    }
    if (/\.(?:img|raw)$/.test(base) && vmLocations.test(name)) {
        return { category: "vm", reason: "Raw image under a VM-related path" };
    }
    if (/\\models\\blobs\\sha256[:-][0-9a-f]{64}$/.test(name)) {
        return { category: "llm", reason: "Ollama-style model blob" };
    }
    if (/(?:^|\\)models--[^\\]+\\blobs\\[0-9a-f]{40,64}$/.test(name)) {
        return { category: "llm", reason: "Hugging Face model cache blob" };
    }
    if (modelFormats.test(base) || /^(?:pytorch_model|ggml[-_]).*\.bin$/.test(base)) {
        return { category: "llm", reason: "Model weight file extension or filename" };
    }
    if (/\.(?:bin|pt|pth|ckpt|onnx|ort|npz)$/.test(base) && modelLocations.test(name)) {
        return { category: "llm", reason: "Possible model weight file under a model-related path" };
    }
    return null;
}

// The exporter writes this column order in both CLI generations. Header labels
// are localized, so validate the row structure rather than hardcoding labels.
const scanHeader = /^"[^"]+"(?:,"[^"]+"){8,9}$/;
const scanRow = /^"([^"]*)",\d+,\d+,(\d+),(-?\d*),(?:"[^"]*"|),([^,]*),(0x[0-9a-f]{8}),0x[0-9a-f]{16}(?:,(?:"[^"]*"|))?$/i;
const FILE_TYPE = 1 << 3;
const SCAN_ERROR = 1 << 14;

function bytesOrNull(field) {
    const value = Number(field);
    return field && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function rank(a, b) {
    return (b.allocatedBytes ?? b.logicalBytes) - (a.allocatedBytes ?? a.logicalBytes) ||
        a.path.localeCompare(b.path);
}

export function mergeReports(first, next) {
    if (!first) return next;
    const buckets = Object.fromEntries(CATEGORIES.map(category => {
        const a = first.buckets[category];
        const b = next.buckets[category];
        return [category, {
            matches: a.matches + b.matches,
            files: [...a.files, ...b.files].sort(rank).slice(0, MAX_RESULTS),
        }];
    }));
    return { buckets, fileCount: first.fileCount + next.fileCount, incomplete: first.incomplete || next.incomplete };
}

function retain(bucket, file) {
    bucket.matches++;
    bucket.files.push(file);
    if (bucket.files.length === MAX_RESULTS * 2) {
        bucket.files.sort(rank);
        bucket.files.length = MAX_RESULTS;
    }
}

export async function analyzeReport(report, roots, { signal, onProgress, scratchDirectory } = {}) {
    const buckets = Object.fromEntries(CATEGORIES.map(category => [category, { matches: 0, files: [] }]));
    const expectedRoots = new Set(roots.map(pathKey));
    const stream = createReadStream(report, { encoding: "utf8", signal });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    let rows = 0;
    let fileCount = 0;
    let incomplete = false;
    try {
        for await (const rawLine of lines) {
            signal?.throwIfAborted();
            if (rows++ === 0) {
                if (!scanHeader.test(rawLine.replace(/^\uFEFF/, ""))) {
                    throw new Error("Unrecognized WinDirStat scan CSV header.");
                }
                continue;
            }
            const fields = scanRow.exec(rawLine);
            if (!fields) throw new Error(`Invalid WinDirStat scan CSV at row ${rows}.`);
            const [, filePath, logical, physical, lastChange, rawFlags] = fields;
            const flags = Number(rawFlags);
            if (flags & SCAN_ERROR) incomplete = true;
            if (!(flags & FILE_TYPE)) {
                expectedRoots.delete(pathKey(filePath));
                continue;
            }
            if (!roots.some(root => withinRoot(filePath, root))) continue;
            if (scratchDirectory && withinRoot(filePath, scratchDirectory)) continue;
            const logicalBytes = bytesOrNull(logical);
            if (logicalBytes === null) throw new Error(`Unsupported file size at CSV row ${rows}.`);
            fileCount++;
            if (fileCount % 10_000 === 0) onProgress?.(fileCount);
            const file = {
                path: filePath,
                logicalBytes,
                allocatedBytes: bytesOrNull(physical),
                lastChange: lastChange || null,
            };
            const match = classify(filePath);
            if (match) retain(buckets[match.category], { ...file, reason: match.reason });
            retain(buckets.largest, file);
        }
    } finally {
        lines.close();
        stream.destroy();
    }
    signal?.throwIfAborted();
    if (rows < 2 || expectedRoots.size) throw new Error("The scan CSV did not include every requested root.");
    for (const bucket of Object.values(buckets)) {
        bucket.files.sort(rank);
        bucket.files.length = Math.min(bucket.files.length, MAX_RESULTS);
    }
    return { buckets, fileCount, incomplete };
}
