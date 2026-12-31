# Shop Inventory

Mobile PWA for browsing inventory, scanning 5-digit SKUs, and updating stock in Google Sheets.

## Features
- **Catalog & Categories:** Browse items by sheet tab and category, or search locally by SKU, name, tab, or bin location.
- **Pick Cart:** Collect items into a bin-sorted pick list, check off picked items, and confirm batch changes (`Repair`, `Shipped`, `Restock`) in one step.
- **Local OCR Scanner:** Read single 5-digit SKUs (`12345` or `#12345#`) and multi-item packing slips via phone camera using `Tesseract.js`.
- **Flexible Photo Discovery:** Loads item images from dedicated image columns, embedded cell hyperlinks (`Cmd + K`), or a structured Google Drive folder configured in the `Settings` tab.
- **Offline Catalog & Photo Cache:** Syncs inventory tabs and item thumbnails into IndexedDB for fast offline lookups, lazy photo loading, and queued restock slips.
- **Responsive Layout:** Adapts from mobile phones to multi-column tablet and desktop grids.

## Setup & Permissions
- **Linked Images Only (No Drive Access):** Leave `Images Folder` blank in `Settings!B3` and grant only Google Sheets + External URL permissions when authorizing Apps Script.
- **Drive Folder Auto-Match (Optional):** To match SKU filenames (`91702.webp`, `.png`, `.jpg`, `.avif`) automatically from a Drive folder, grant read-only Drive access (`drive.readonly`) and paste the root folder link into `Settings`.

## Usage
1. Open the app on your phone, tap **Connection & queue**, and enter your `ACCESS_KEY`.
2. Browse groups in **Catalog**, search by keyword or SKU, or switch to **Scan** to read a label or packing slip.
3. Update stock directly on an item card or add multiple items to **Cart** to pick by bin location.
