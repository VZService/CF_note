-- Replace uppercase EDGEEVER watermarks left in demo notes.
UPDATE memos SET excerpt = REPLACE(excerpt, 'EDGEEVER', 'VNote') WHERE excerpt GLOB '*EDGEEVER*';
UPDATE memo_contents
SET content_json = REPLACE(content_json, 'EDGEEVER', 'VNote'),
    content_markdown = REPLACE(content_markdown, 'EDGEEVER', 'VNote'),
    content_text = REPLACE(content_text, 'EDGEEVER', 'VNote')
WHERE content_json GLOB '*EDGEEVER*' OR content_markdown GLOB '*EDGEEVER*' OR content_text GLOB '*EDGEEVER*';
UPDATE memo_revisions
SET title = REPLACE(title, 'EDGEEVER', 'VNote'),
    content_json = REPLACE(content_json, 'EDGEEVER', 'VNote'),
    content_markdown = REPLACE(content_markdown, 'EDGEEVER', 'VNote'),
    content_text = REPLACE(content_text, 'EDGEEVER', 'VNote')
WHERE title GLOB '*EDGEEVER*' OR content_json GLOB '*EDGEEVER*' OR content_markdown GLOB '*EDGEEVER*' OR content_text GLOB '*EDGEEVER*';
UPDATE ee_table_records
SET search_text = REPLACE(search_text, 'EDGEEVER', 'VNote'),
    cells_json = REPLACE(cells_json, 'EDGEEVER', 'VNote'),
    normalized_json = REPLACE(normalized_json, 'EDGEEVER', 'VNote')
WHERE search_text GLOB '*EDGEEVER*' OR cells_json GLOB '*EDGEEVER*' OR normalized_json GLOB '*EDGEEVER*';
INSERT INTO memos_fts(memos_fts) VALUES('rebuild');
