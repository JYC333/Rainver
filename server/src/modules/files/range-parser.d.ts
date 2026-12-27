declare module "range-parser" {
  /** -1: unsatisfiable; -2: malformed. */
  export default function rangeParser(size: number, header: string): { start: number; end: number }[] | -1 | -2;
}
