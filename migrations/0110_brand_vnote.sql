-- Rename seeded brand text from EdgeEver to VNote in user-visible data.
UPDATE memos
SET title = REPLACE(title, 'EdgeEver', 'VNote'),
    excerpt = REPLACE(excerpt, 'EdgeEver', 'VNote')
WHERE title LIKE '%EdgeEver%' OR excerpt LIKE '%EdgeEver%';

UPDATE memo_contents
SET content_json = REPLACE(content_json, 'EdgeEver', 'VNote'),
    content_markdown = REPLACE(content_markdown, 'EdgeEver', 'VNote'),
    content_text = REPLACE(content_text, 'EdgeEver', 'VNote')
WHERE content_json LIKE '%EdgeEver%'
   OR content_markdown LIKE '%EdgeEver%'
   OR content_text LIKE '%EdgeEver%';

UPDATE memo_revisions
SET title = REPLACE(title, 'EdgeEver', 'VNote'),
    content_json = REPLACE(content_json, 'EdgeEver', 'VNote'),
    content_markdown = REPLACE(content_markdown, 'EdgeEver', 'VNote'),
    content_text = REPLACE(content_text, 'EdgeEver', 'VNote')
WHERE title LIKE '%EdgeEver%'
   OR content_json LIKE '%EdgeEver%'
   OR content_markdown LIKE '%EdgeEver%'
   OR content_text LIKE '%EdgeEver%';

UPDATE ee_table_records
SET search_text = REPLACE(search_text, 'EdgeEver', 'VNote'),
    cells_json = REPLACE(cells_json, 'EdgeEver', 'VNote'),
    normalized_json = REPLACE(normalized_json, 'EdgeEver', 'VNote')
WHERE search_text LIKE '%EdgeEver%'
   OR cells_json LIKE '%EdgeEver%'
   OR normalized_json LIKE '%EdgeEver%';

INSERT INTO memos_fts(memos_fts) VALUES('rebuild');
