/** Images imported with `with { type: "file" }` resolve to a path that also works inside the compiled binary. */
declare module "*.png" {
  const path: string;
  export default path;
}
