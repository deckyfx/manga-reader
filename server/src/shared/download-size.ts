/**
 * The size of a model to download, as Settings and the setup both say it: in decimal units (1 GB = 1,000,000,000
 * bytes), as Hugging Face lists its files and the README its models, so the same model is "5.8 GB" everywhere.
 * Browser-safe.
 */
export function downloadSize(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
  if (bytes >= 1e3) return `${Math.round(bytes / 1e3)} kB`;
  return `${bytes} B`;
}
