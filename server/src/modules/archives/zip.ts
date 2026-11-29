import { unzipSync } from "fflate";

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
