/**
 * 資料夾連接器（本機資料夾或掛載的網路磁碟）。
 *
 * 權限跟檔案伺服器一樣從資料夾繼承：每層資料夾可以放一個 _access.json，
 *   { "groups": ["team"], "owner": "平台維運部", "files": { "salary.pdf": { "groups": ["hr"] } } }
 * 檔案用離它最近的那一層（files 裡有寫就用檔案自己的）。一路往上都沒有 _access.json 的檔案只有 admin 看得到：
 * 寧可查不到，也不要外洩。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { SUPPORTED, type Connector, type SourceItem } from "./types.js";

interface Access {
  groups?: string[];
  owner?: string;
  files?: Record<string, { groups?: string[]; owner?: string }>;
}

const ACCESS_FILE = "_access.json";

function readAccess(dir: string): Access | null {
  const f = join(dir, ACCESS_FILE);
  if (!existsSync(f)) return null;
  try {
    return JSON.parse(readFileSync(f, "utf8")) as Access;
  } catch {
    throw new Error(`${f} 不是合法的 JSON`);
  }
}

/** 從檔案所在資料夾往上找，第一個有寫 groups 的 _access.json 決定權限；owner 也一樣往上找。 */
export function resolveAccess(root: string, file: string): { acl: string[]; owner?: string } {
  const name = file.split(/[\\/]/).pop()!;
  let acl: string[] | undefined;
  let owner: string | undefined;
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    const a = readAccess(dir);
    const own = a?.files?.[name];
    if (dir === dirname(file) && own) {
      acl ??= own.groups;
      owner ??= own.owner;
    }
    acl ??= a?.groups;
    owner ??= a?.owner;
    if (relative(root, dir) === "" || dir === dirname(dir)) break;
  }
  return { acl: acl?.length ? acl : ["admin"], ...(owner ? { owner } : {}) };
}

export class FolderConnector implements Connector {
  constructor(private root: string) {}

  async list(): Promise<SourceItem[]> {
    if (!existsSync(this.root)) throw new Error(`資料夾不存在：${this.root}`);
    const out: SourceItem[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name.startsWith(".") || e.name.startsWith("_")) continue;
        const full = join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.isFile() && SUPPORTED.test(e.name)) {
          const st = statSync(full);
          const rel = relative(this.root, full).split(sep).join("/");
          out.push({
            externalId: rel,
            name: e.name,
            location: rel,
            version: `${Math.round(st.mtimeMs)}-${st.size}`,
            modifiedAt: st.mtime.toISOString(),
            ...resolveAccess(this.root, full),
            read: () => readFile(full),
          });
        }
      }
    };
    walk(this.root);
    return out.sort((a, b) => a.externalId.localeCompare(b.externalId));
  }
}
