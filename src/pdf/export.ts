import type { App } from '../app';
import type { Store } from '../core/store';

/** Asset id of the PDF whose page is selected, or null. */
export function selectedPdfAsset(store: Store): string | null {
  void store;
  return null;
}

/** Download the original PDF with what was drawn over its pages stamped on. */
export async function exportAnnotatedPdf(app: App, assetId: string): Promise<void> {
  void app, assetId;
}
