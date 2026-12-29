# SKU Scanner

Mobile PWA for scanning 5-digit SKUs, searching parts, and managing inventory in Google Sheets.

## Features
- **Local OCR Scanner:** Reads single 5-digit SKUs (`12345` or `#12345#`) and multi-item packing slips via phone camera using `Tesseract.js`.
- **Fast Offline Catalog:** Syncs inventory tabs into IndexedDB for instant local search by SKU, part name, model tab, or bin location.
- **Photo Previews & Cache:** Displays Google Drive part thumbnails immediately and caches them locally in IndexedDB.
- **Stock Updates & Batch Restock:** Deducts stock (`Repair`, `Order Shipped`), processes multi-SKU restock slips, and queues offline changes safely.

## Usage
1. Open the app on your phone and tap **Connect** to enter your `SCANNER_KEY`.
2. Wait for the local catalog to sync, then search by keyword/SKU or point the camera at a label.
3. Tap **Find SKU** to view bin locations and deduct stock, or **Restock** to scan single boxes and packing slips.
