# Published journal reads

Public journal lists, keyword Search, article detail, subcategories, comments/count reads and topic discovery now apply publication status in the database query. Topic results use an exact, case-insensitive label; keyword Search treats the input as literal text. Ordinary readers receive only public article fields.

Signed Author/Admin reading of editorial lists and drafts is unchanged. A request explicitly marked published-only remains published-only even for staff. Auth-sensitive reads vary on Authorization and are not shared-cacheable.

Run `npm run test:blog-read` for synthetic HTTP contract checks. The fixture mounts the same route code with known records and a test-only role adapter; it makes no production requests, mutates no real records, and sends no emails. Run `npm run test:blog-read:mongo` for the same route backed by a disposable loopback MongoDB. Verify the protected preview and physical iPhone flow before release. The frontend's existing Search contract is compatible, so no new endpoint or coordinated frontend cutover is required for this read policy.
