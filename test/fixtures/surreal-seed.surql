-- ------------------------------
-- OPTION
-- ------------------------------

OPTION IMPORT;

-- ------------------------------
-- ANALYZERS
-- ------------------------------

DEFINE ANALYZER cm_text TOKENIZERS BLANK,CLASS,CAMEL FILTERS LOWERCASE, ASCII;

-- ------------------------------
-- TABLE: about
-- ------------------------------

DEFINE TABLE about TYPE RELATION SCHEMALESS PERMISSIONS NONE;

DEFINE FIELD OVERWRITE in ON about TYPE record PERMISSIONS FULL;
DEFINE FIELD OVERWRITE out ON about TYPE record PERMISSIONS FULL;



-- ------------------------------
-- TABLE DATA: about
-- ------------------------------

INSERT RELATION [ { id: about:4yom1m11r2warm2socka, in: commit:`/repo::h1`, out: project:3aryb165k6l2x4fzmosr }, { id: about:78dumcsetbvd9jjwnw4d, in: document:`/notes/m.md`, out: project:3aryb165k6l2x4fzmosr }, { id: about:xntgovhcowrfkak9ebpt, in: session:`cursor::m1`, out: project:3aryb165k6l2x4fzmosr } ];

-- ------------------------------
-- TABLE: backlog_item
-- ------------------------------

DEFINE TABLE backlog_item TYPE ANY SCHEMALESS PERMISSIONS NONE;

DEFINE FIELD OVERWRITE claimed_at ON backlog_item TYPE none | datetime PERMISSIONS FULL;
DEFINE FIELD OVERWRITE claimed_by ON backlog_item TYPE none | string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE created_at ON backlog_item TYPE datetime PERMISSIONS FULL;
DEFINE FIELD OVERWRITE fingerprint ON backlog_item TYPE string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE kind ON backlog_item TYPE string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE project ON backlog_item TYPE none | string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE source_id ON backlog_item TYPE string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE source_present ON backlog_item TYPE bool DEFAULT true PERMISSIONS FULL;
DEFINE FIELD OVERWRITE source_table ON backlog_item TYPE string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE status ON backlog_item TYPE string DEFAULT 'open' PERMISSIONS FULL;
DEFINE FIELD OVERWRITE text ON backlog_item TYPE string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE topic ON backlog_item TYPE string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE updated_at ON backlog_item TYPE datetime PERMISSIONS FULL;
DEFINE FIELD OVERWRITE updated_by ON backlog_item TYPE none | string PERMISSIONS FULL;

DEFINE INDEX backlog_status ON backlog_item FIELDS status;
DEFINE INDEX backlog_topic ON backlog_item FIELDS topic;


-- ------------------------------
-- TABLE DATA: backlog_item
-- ------------------------------

INSERT [ { claimed_at: d'2026-10-24T19:48:21.593043851Z', claimed_by: 'agent-a', created_at: d'2026-10-24T19:48:21.591936801Z', doc_status: NULL, fingerprint: 'fpm', id: backlog_item:fpm, kind: 'task', rel_path: NULL, source_id: '/notes/m.md', source_present: true, source_table: 'document', status: 'in_progress', text: 'Migrate', topic: 'storage', updated_at: d'2026-10-24T19:48:21.593045322Z', updated_by: 'agent-a' } ];

-- ------------------------------
-- TABLE: changed
-- ------------------------------

DEFINE TABLE changed TYPE RELATION SCHEMALESS PERMISSIONS NONE;

DEFINE FIELD OVERWRITE in ON changed TYPE record PERMISSIONS FULL;
DEFINE FIELD OVERWRITE out ON changed TYPE record PERMISSIONS FULL;



-- ------------------------------
-- TABLE DATA: changed
-- ------------------------------

INSERT RELATION [ { id: changed:1phdirkzxwp8jwgrj80p, in: commit:`/repo::h1`, out: file:e7js1vynxiv0szc8nanr } ];

-- ------------------------------
-- TABLE: command
-- ------------------------------

DEFINE TABLE command TYPE ANY SCHEMALESS PERMISSIONS NONE;

DEFINE FIELD OVERWRITE text ON command TYPE string PERMISSIONS FULL;

DEFINE INDEX command_ft ON command FIELDS text FULLTEXT ANALYZER cm_text BM25(1.2,0.75);


-- ------------------------------
-- TABLE DATA: command
-- ------------------------------

INSERT [ { id: command:rte641slk4qza4x0653c, text: 'npm test' } ];

-- ------------------------------
-- TABLE: commit
-- ------------------------------

DEFINE TABLE `commit` TYPE ANY SCHEMALESS PERMISSIONS NONE;

DEFINE FIELD OVERWRITE author ON `commit` TYPE none | string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE branch ON `commit` TYPE none | string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE committed_at ON `commit` TYPE none | datetime PERMISSIONS FULL;
DEFINE FIELD OVERWRITE hash ON `commit` TYPE string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE message ON `commit` TYPE string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE project ON `commit` TYPE none | string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE repo ON `commit` TYPE none | string PERMISSIONS FULL;

DEFINE INDEX commit_ft ON `commit` FIELDS message FULLTEXT ANALYZER cm_text BM25(1.2,0.75);


-- ------------------------------
-- TABLE DATA: commit
-- ------------------------------

INSERT [ { committed_at: d'2026-10-02T00:00:00Z', hash: 'h1', id: commit:`/repo::h1`, message: 'Add migration', project: 'alpha', repo: '/repo' } ];

-- ------------------------------
-- TABLE: contains
-- ------------------------------

DEFINE TABLE contains TYPE RELATION SCHEMALESS PERMISSIONS NONE;

DEFINE FIELD OVERWRITE in ON contains TYPE record PERMISSIONS FULL;
DEFINE FIELD OVERWRITE out ON contains TYPE record PERMISSIONS FULL;



-- ------------------------------
-- TABLE DATA: contains
-- ------------------------------

INSERT RELATION [ { id: contains:errcdecp5hxkbhukm83b, in: session:`cursor::m1`, out: prompt:wcut5abjwtu2p8zzc7s8 } ];

-- ------------------------------
-- TABLE: decided
-- ------------------------------

DEFINE TABLE decided TYPE RELATION SCHEMALESS PERMISSIONS NONE;

DEFINE FIELD OVERWRITE in ON decided TYPE record PERMISSIONS FULL;
DEFINE FIELD OVERWRITE out ON decided TYPE record PERMISSIONS FULL;



-- ------------------------------
-- TABLE DATA: decided
-- ------------------------------

INSERT RELATION [ { id: decided:1dhdouzwd41jkv1280sh, in: document:`/notes/m.md`, out: decision:kcd690d1ldm99c98ffu9 }, { id: decided:bngc3b73l4swyhkx9ddt, in: session:`cursor::m1`, out: decision:8roerukc319t7605dc54 } ];

-- ------------------------------
-- TABLE: decision
-- ------------------------------

DEFINE TABLE decision TYPE ANY SCHEMALESS PERMISSIONS NONE;

DEFINE FIELD OVERWRITE confidence ON decision TYPE none | number PERMISSIONS FULL;
DEFINE FIELD OVERWRITE kind ON decision TYPE none | string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE text ON decision TYPE string PERMISSIONS FULL;

DEFINE INDEX decision_ft ON decision FIELDS text FULLTEXT ANALYZER cm_text BM25(1.2,0.75);


-- ------------------------------
-- TABLE DATA: decision
-- ------------------------------

INSERT [ { confidence: 0.5f, id: decision:8roerukc319t7605dc54, kind: 'tech', text: 'Copy every id' }, { confidence: 0.5f, id: decision:kcd690d1ldm99c98ffu9, kind: 'decision', text: 'Keep the notes' }, { id: decision:orphan, kind: 'todo', text: 'nobody owns this' } ];

-- ------------------------------
-- TABLE: document
-- ------------------------------

DEFINE TABLE document TYPE ANY SCHEMALESS PERMISSIONS NONE;

DEFINE FIELD OVERWRITE bytes ON document TYPE none | number PERMISSIONS FULL;
DEFINE FIELD OVERWRITE content ON document TYPE none | string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE corpus ON document TYPE string DEFAULT 'file' PERMISSIONS FULL;
DEFINE FIELD OVERWRITE ext ON document TYPE none | string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE frontmatter ON document TYPE none | object PERMISSIONS FULL;
DEFINE FIELD OVERWRITE headings ON document TYPE none | array<string> PERMISSIONS FULL;
DEFINE FIELD OVERWRITE headings.* ON document TYPE string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE path ON document TYPE string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE pinned ON document TYPE bool DEFAULT false PERMISSIONS FULL;
DEFINE FIELD OVERWRITE project ON document TYPE none | string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE source_mtime ON document TYPE none | datetime PERMISSIONS FULL;
DEFINE FIELD OVERWRITE tags ON document TYPE none | array<string> PERMISSIONS FULL;
DEFINE FIELD OVERWRITE tags.* ON document TYPE string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE title ON document TYPE none | string PERMISSIONS FULL;

DEFINE INDEX document_ft_content ON document FIELDS content FULLTEXT ANALYZER cm_text BM25(1.2,0.75);
DEFINE INDEX document_ft_title ON document FIELDS title FULLTEXT ANALYZER cm_text BM25(1.2,0.75);
DEFINE INDEX document_path ON document FIELDS path UNIQUE;


-- ------------------------------
-- TABLE DATA: document
-- ------------------------------

INSERT [ { content: 'migration notes', corpus: 'note', frontmatter: { a: 1 }, id: document:`/notes/m.md`, path: '/notes/m.md', pinned: false, project: 'alpha', tags: ['db'], title: 'M' } ];

-- ------------------------------
-- TABLE: evidence
-- ------------------------------

DEFINE TABLE evidence TYPE RELATION SCHEMALESS PERMISSIONS NONE;

DEFINE FIELD OVERWRITE in ON evidence TYPE record PERMISSIONS FULL;
DEFINE FIELD OVERWRITE out ON evidence TYPE record PERMISSIONS FULL;



-- ------------------------------
-- TABLE DATA: evidence
-- ------------------------------

INSERT RELATION [ { id: evidence:gpg9u7w5l56amo7bc25f, in: pattern:xk5kzkv755zktennmm13, out: session:`cursor::m1` } ];

-- ------------------------------
-- TABLE: file
-- ------------------------------

DEFINE TABLE file TYPE ANY SCHEMALESS PERMISSIONS NONE;

DEFINE FIELD OVERWRITE language ON file TYPE none | string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE path ON file TYPE string PERMISSIONS FULL;



-- ------------------------------
-- TABLE DATA: file
-- ------------------------------

INSERT [ { id: file:e7js1vynxiv0szc8nanr, path: '/repo/a.ts' } ];

-- ------------------------------
-- TABLE: links
-- ------------------------------

DEFINE TABLE links TYPE RELATION SCHEMALESS PERMISSIONS NONE;

DEFINE FIELD OVERWRITE in ON links TYPE record PERMISSIONS FULL;
DEFINE FIELD OVERWRITE out ON links TYPE record PERMISSIONS FULL;



-- ------------------------------
-- TABLE DATA: links
-- ------------------------------


-- ------------------------------
-- TABLE: mentions
-- ------------------------------

DEFINE TABLE mentions TYPE RELATION SCHEMALESS PERMISSIONS NONE;

DEFINE FIELD OVERWRITE in ON mentions TYPE record PERMISSIONS FULL;
DEFINE FIELD OVERWRITE out ON mentions TYPE record PERMISSIONS FULL;



-- ------------------------------
-- TABLE DATA: mentions
-- ------------------------------


-- ------------------------------
-- TABLE: pattern
-- ------------------------------

DEFINE TABLE pattern TYPE ANY SCHEMALESS PERMISSIONS NONE;

DEFINE FIELD OVERWRITE action ON pattern TYPE none | string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE first_seen ON pattern TYPE none | datetime PERMISSIONS FULL;
DEFINE FIELD OVERWRITE key ON pattern TYPE string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE kind ON pattern TYPE string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE label ON pattern TYPE string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE last_seen ON pattern TYPE none | datetime PERMISSIONS FULL;
DEFINE FIELD OVERWRITE muted ON pattern TYPE bool DEFAULT false PERMISSIONS FULL;
DEFINE FIELD OVERWRITE pinned ON pattern TYPE bool DEFAULT false PERMISSIONS FULL;
DEFINE FIELD OVERWRITE scope ON pattern TYPE string DEFAULT '*' PERMISSIONS FULL;
DEFINE FIELD OVERWRITE score ON pattern TYPE none | number PERMISSIONS FULL;
DEFINE FIELD OVERWRITE support ON pattern TYPE none | number PERMISSIONS FULL;
DEFINE FIELD OVERWRITE symbol ON pattern TYPE none | string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE updated_at ON pattern TYPE none | datetime PERMISSIONS FULL;

DEFINE INDEX pattern_key ON pattern FIELDS key UNIQUE;


-- ------------------------------
-- TABLE DATA: pattern
-- ------------------------------

INSERT [ { action: 'npm', id: pattern:xk5kzkv755zktennmm13, key: 'npm', kind: 'tool', label: 'npm', muted: false, pinned: false, scope: '*', score: 0.9f, support: 1, symbol: '→', updated_at: d'2026-10-24T19:48:21.593931448Z' } ];

-- ------------------------------
-- TABLE: pattern_pref
-- ------------------------------

DEFINE TABLE pattern_pref TYPE ANY SCHEMALESS PERMISSIONS NONE;

DEFINE FIELD OVERWRITE action ON pattern_pref TYPE none | string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE key ON pattern_pref TYPE string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE state ON pattern_pref TYPE string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE updated_at ON pattern_pref TYPE none | datetime PERMISSIONS FULL;

DEFINE INDEX pattern_pref_key ON pattern_pref FIELDS key UNIQUE;


-- ------------------------------
-- TABLE DATA: pattern_pref
-- ------------------------------

INSERT [ { id: pattern_pref:r4xx35asr2jh6q9zibg1, key: 'npm', state: 'pinned', updated_at: d'2026-10-24T19:48:21.594981273Z' } ];

-- ------------------------------
-- TABLE: person
-- ------------------------------

DEFINE TABLE person TYPE ANY SCHEMALESS PERMISSIONS NONE;

DEFINE FIELD OVERWRITE email ON person TYPE none | string PERMISSIONS FULL;



-- ------------------------------
-- TABLE DATA: person
-- ------------------------------


-- ------------------------------
-- TABLE: profile
-- ------------------------------

DEFINE TABLE profile TYPE ANY SCHEMALESS PERMISSIONS NONE;




-- ------------------------------
-- TABLE DATA: profile
-- ------------------------------

INSERT [ { data: { top: ['npm'] }, id: profile:current, updated_at: d'2026-10-24T19:48:21.595528305Z' } ];

-- ------------------------------
-- TABLE: project
-- ------------------------------

DEFINE TABLE project TYPE ANY SCHEMALESS PERMISSIONS NONE;

DEFINE FIELD OVERWRITE name ON project TYPE string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE path ON project TYPE none | string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE slug ON project TYPE string PERMISSIONS FULL;

DEFINE INDEX project_slug ON project FIELDS slug UNIQUE;


-- ------------------------------
-- TABLE DATA: project
-- ------------------------------

INSERT [ { id: project:3aryb165k6l2x4fzmosr, name: 'alpha', slug: 'alpha' } ];

-- ------------------------------
-- TABLE: prompt
-- ------------------------------

DEFINE TABLE prompt TYPE ANY SCHEMALESS PERMISSIONS NONE;

DEFINE FIELD OVERWRITE role ON prompt TYPE string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE text ON prompt TYPE string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE ts ON prompt TYPE none | datetime PERMISSIONS FULL;

DEFINE INDEX prompt_ft ON prompt FIELDS text FULLTEXT ANALYZER cm_text BM25(1.2,0.75);


-- ------------------------------
-- TABLE DATA: prompt
-- ------------------------------

INSERT [ { id: prompt:wcut5abjwtu2p8zzc7s8, role: 'user', text: 'Plan the migration', ts: d'2026-10-01T10:01:00Z' } ];

-- ------------------------------
-- TABLE: ran
-- ------------------------------

DEFINE TABLE ran TYPE RELATION SCHEMALESS PERMISSIONS NONE;

DEFINE FIELD OVERWRITE in ON ran TYPE record PERMISSIONS FULL;
DEFINE FIELD OVERWRITE out ON ran TYPE record PERMISSIONS FULL;



-- ------------------------------
-- TABLE DATA: ran
-- ------------------------------

INSERT RELATION [ { id: ran:cpu24firtlhamdtcrdrb, in: session:`cursor::m1`, out: command:rte641slk4qza4x0653c }, { id: ran:oht6g04bhjchh7m5wyy9, in: session:`cursor::m1`, out: command:rte641slk4qza4x0653c } ];

-- ------------------------------
-- TABLE: repo
-- ------------------------------

DEFINE TABLE repo TYPE ANY SCHEMALESS PERMISSIONS NONE;

DEFINE FIELD OVERWRITE remote ON repo TYPE none | string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE root_path ON repo TYPE none | string PERMISSIONS FULL;



-- ------------------------------
-- TABLE DATA: repo
-- ------------------------------


-- ------------------------------
-- TABLE: session
-- ------------------------------

DEFINE TABLE session TYPE ANY SCHEMALESS PERMISSIONS NONE;

DEFINE FIELD OVERWRITE ended_at ON session TYPE none | datetime PERMISSIONS FULL;
DEFINE FIELD OVERWRITE external_id ON session TYPE string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE pinned ON session TYPE bool DEFAULT false PERMISSIONS FULL;
DEFINE FIELD OVERWRITE project ON session TYPE none | string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE source_mtime ON session TYPE none | datetime PERMISSIONS FULL;
DEFINE FIELD OVERWRITE started_at ON session TYPE none | datetime PERMISSIONS FULL;
DEFINE FIELD OVERWRITE status ON session TYPE string DEFAULT 'raw' PERMISSIONS FULL;
DEFINE FIELD OVERWRITE summary ON session TYPE none | string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE tags ON session TYPE none | array<string> PERMISSIONS FULL;
DEFINE FIELD OVERWRITE tags.* ON session TYPE string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE title ON session TYPE none | string PERMISSIONS FULL;
DEFINE FIELD OVERWRITE tool ON session TYPE string PERMISSIONS FULL;

DEFINE INDEX session_ft ON session FIELDS summary FULLTEXT ANALYZER cm_text BM25(1.2,0.75);
DEFINE INDEX session_uident ON session FIELDS tool, external_id UNIQUE;


-- ------------------------------
-- TABLE DATA: session
-- ------------------------------

INSERT [ { external_id: 'm1', id: session:`cursor::m1`, pinned: true, project: 'alpha', started_at: d'2026-10-01T10:00:00Z', status: 'ready', summary: 'Planned the migration', summary_embedding: NULL, tags: ['infra'], title: 'Migration', tool: 'cursor' } ];

-- ------------------------------
-- TABLE: tool_call
-- ------------------------------

DEFINE TABLE tool_call TYPE ANY SCHEMALESS PERMISSIONS NONE;

DEFINE FIELD OVERWRITE name ON tool_call TYPE string PERMISSIONS FULL;



-- ------------------------------
-- TABLE DATA: tool_call
-- ------------------------------


-- ------------------------------
-- TABLE: touched
-- ------------------------------

DEFINE TABLE touched TYPE RELATION SCHEMALESS PERMISSIONS NONE;

DEFINE FIELD OVERWRITE in ON touched TYPE record PERMISSIONS FULL;
DEFINE FIELD OVERWRITE out ON touched TYPE record PERMISSIONS FULL;



-- ------------------------------
-- TABLE DATA: touched
-- ------------------------------

INSERT RELATION [ { id: touched:44vfoiak0imjucve1j9v, in: session:`cursor::m1`, op: 'edit', out: file:e7js1vynxiv0szc8nanr } ];

