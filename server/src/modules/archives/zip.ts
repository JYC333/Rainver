import { strToU8, unzipSync, zipSync } from "fflate";

export { Unzip, UnzipInflate } from "fflate";

/** Visit central-directory entries without inflating their contents. */
export function visitZipDirectory(
  archive: Uint8Array,
  visit: (entry: { name: string; originalSize: number }) => void,
): void {
  unzipSync(archive, {
    filter(entry) {
      visit(entry);
      return false;
    },
  });
}

/** One archive of UTF-8 text files, by path. */
export function zipTextFiles(files: Record<string, string>): Uint8Array {
  return zipSync(Object.fromEntries(Object.entries(files).map(([path, text]) => [path, strToU8(text)])));
}
