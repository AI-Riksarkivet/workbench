-- The annotator's own state: its projects, the tasks sent into them, each task's draft. Applied once a release by the
-- release's migration Job (`annotator.state.migrate`), as the migrator role that owns every object here, inside one
-- transaction holding an advisory lock, so it is written to be re-run: the Job applies it over a database at any earlier
-- revision, and a pod applies nothing (it checks the revision `schema_revision` holds). `$project_states`,
-- `$task_states` and `$export_states` are filled from the enums of the models at apply time, so the checks below cannot drift
-- from the models; a literal dollar sign is written `$$`.
--
-- Each row holds its Pydantic document whole (`document`), beside the few columns a query filters, sorts or locks on.
-- The document is authoritative; every column is written from it in the same statement.

CREATE TABLE IF NOT EXISTS projects (
    project_id          text        PRIMARY KEY,
    tenant              text        NOT NULL,
    state               text        NOT NULL,
    created_at          timestamptz NOT NULL,
    -- The publish run's lease: which process drives the project's publish, and until when. A run claims it in one
    -- statement against the database clock when it is absent or expired, renews it between the saga's steps and
    -- releases it when it ends; a run that stops renewing loses it at its expiry, and any replica's re-drive claims it.
    publish_owner       text,
    publish_lease_until timestamptz,
    document            jsonb       NOT NULL,
    CHECK ((publish_owner IS NULL) = (publish_lease_until IS NULL))
);
ALTER TABLE projects DROP CONSTRAINT IF EXISTS projects_state_known;
ALTER TABLE projects ADD CONSTRAINT projects_state_known CHECK (state IN ($project_states));
-- An organisation's landing lists its projects oldest first.
CREATE INDEX IF NOT EXISTS projects_of_tenant ON projects (tenant, created_at, project_id);
-- The re-drive finds the publishes no live run holds.
CREATE INDEX IF NOT EXISTS projects_publishing ON projects (publish_lease_until) WHERE state = 'publishing';

-- A consensus group belongs to exactly one project: every replica names its group and its project together, and the
-- foreign key on `tasks` admits only the pair this table holds.
CREATE TABLE IF NOT EXISTS replica_groups (
    replica_of text PRIMARY KEY,
    project_id text NOT NULL REFERENCES projects (project_id) ON DELETE CASCADE,
    UNIQUE (replica_of, project_id)
);

CREATE TABLE IF NOT EXISTS tasks (
    task_id          text PRIMARY KEY,
    project_id       text NOT NULL REFERENCES projects (project_id) ON DELETE CASCADE,
    state            text NOT NULL,
    -- A claim is its holder and its expiry: a claim past its expiry is read as released (`lease_expires_at` against
    -- the database clock), and the `lease_expired` edge is written the next time the row is locked.
    assignee         text,
    lease_expires_at timestamptz,
    -- The consensus group a replica belongs to (`{group}-r{k}`); a claim locks every replica of its group.
    replica_of       text,
    document         jsonb NOT NULL,
    FOREIGN KEY (replica_of, project_id) REFERENCES replica_groups (replica_of, project_id),
    CHECK (
        replica_of IS NULL
        OR (left(task_id, length(replica_of) + 2) = replica_of || '-r' AND substr(task_id, length(replica_of) + 3) ~ '^[0-9]+$$')
    )
);
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_state_known;
ALTER TABLE tasks ADD CONSTRAINT tasks_state_known CHECK (state IN ($task_states));
CREATE INDEX IF NOT EXISTS tasks_of_project ON tasks (project_id, task_id);

-- What the data manager filters and sorts a project's items on, read from the document by Postgres itself: a stored
-- generated column is recomputed on every write of the row and computed for every row already there when it is added,
-- so the document stays the one truth and no write path can leave a column behind it. A listing reads these narrow
-- columns and never the (toasted) document of a row it does not answer.
--
-- A STORED VALUE IS NEVER STALE, by construction rather than by care. Postgres computes a stored generated column when a
-- row is written and never again, so two edits would leave rows written before them holding what an older definition
-- computed, with nothing to say so: changing a column's expression here (`ADD COLUMN IF NOT EXISTS` keeps the one the
-- database holds), and changing the body of a function a column calls (Postgres uses a replaced body only for rows written
-- after it). So:
--   * every generated column is declared through `annotator_declare_generated`, which compares the expression and type
--     the database holds (`pg_attrdef`, deparsed by `pg_get_expr`) with the declared ones, deparsed the same way, and drops
--     and adds the column again when they differ, which computes it for every row; when they match it changes nothing;
--   * a function a column calls is NAMED BY ITS BODY: `annotator_declare_function` names it `<base>_<the first 12 hex of
--     the SHA-256 of its body>`, the body read with carriage returns removed, every run of whitespace made one space and
--     the ends trimmed, creates it when absent, and leaves it alone when present (the name is the body). A column's
--     expression names a function by its base in double braces (`{{annotator_instant}}`), which the declaration fills in
--     with that name. So edit a body freely: a cosmetic edit (indentation, line endings, spacing) keeps its name and
--     changes nothing, and a real one gives a new name, so the columns that call it converge, computing every row once.
--     A run of whitespace inside a string literal of a body is read as one space too: a change there alone is not seen.
--     Every function named by a base this file declares and no longer current is dropped once the columns have moved on.
-- Each convergence drops a column and adds it again, which takes one of a table's 1,600 column numbers for good (a
-- dropped column keeps its number), so it must happen only on a real change; the comparisons above make it so.
-- All of it runs inside the migration's transaction under its advisory lock (`annotator.state.migrate`), so a run
-- converges alone.
CREATE OR REPLACE FUNCTION annotator_declare_function(base text, args text, returns text, body text) RETURNS text
    LANGUAGE plpgsql AS $$fn$$
DECLARE
    name text := base || '_' || left(encode(sha256(convert_to(btrim(regexp_replace(replace(body, chr(13), ''), '\s+', ' ', 'g')), 'UTF8')), 'hex'), 12);
BEGIN
    IF to_regprocedure(format('%I(%s)', name, args)) IS NULL THEN
        EXECUTE format('CREATE FUNCTION %I(%s) RETURNS %s LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS %L', name, args, returns, body);
    END IF;
    PERFORM set_config('annotator.fn.' || base, name, true);
    RETURN name;
END
$$fn$$;
-- Drop every function named by ``base`` (itself, or `<base>_<suffix>`) but the current one: run once no column calls them.
CREATE OR REPLACE FUNCTION annotator_drop_superseded(base text) RETURNS void
    LANGUAGE plpgsql AS $$fn$$
DECLARE
    superseded regprocedure;
BEGIN
    FOR superseded IN
        SELECT p.oid::regprocedure FROM pg_proc p
        WHERE p.pronamespace = current_schema()::regnamespace
          AND (p.proname = base OR p.proname ~ ('^' || base || '_[0-9a-z]+$$'))
          AND p.proname <> current_setting('annotator.fn.' || base)
    LOOP
        EXECUTE format('DROP FUNCTION %s', superseded);
    END LOOP;
END
$$fn$$;
CREATE OR REPLACE FUNCTION annotator_declare_generated(tbl text, col text, typ text, expr text) RETURNS void
    LANGUAGE plpgsql AS $$fn$$
DECLARE
    present boolean := false;
    held text;
    wanted text;
    called text;
BEGIN
    -- The functions it calls, by the names their bodies give them in this apply.
    FOR called IN SELECT DISTINCT m[1] FROM regexp_matches(expr, '\{\{([a-z_0-9]+)\}\}', 'g') AS m LOOP
        expr := replace(expr, '{{' || called || '}}', current_setting('annotator.fn.' || called));
    END LOOP;
    SELECT true, format_type(a.atttypid, a.atttypmod) || ' ' || coalesce(a.attgenerated::text, '') || ' ' || coalesce(pg_get_expr(d.adbin, d.adrelid), '')
        INTO present, held
        FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE a.attrelid = to_regclass(tbl) AND a.attname = col AND NOT a.attisdropped;
    -- The declared column deparsed the way the held one is: on a scratch table with the same `document`.
    EXECUTE format('CREATE TEMP TABLE annotator_declared (document jsonb, declared %s GENERATED ALWAYS AS (%s) STORED)', typ, expr);
    SELECT format_type(a.atttypid, a.atttypmod) || ' ' || a.attgenerated::text || ' ' || pg_get_expr(d.adbin, d.adrelid) INTO wanted
        FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE a.attrelid = 'pg_temp.annotator_declared'::regclass AND a.attname = 'declared';
    DROP TABLE pg_temp.annotator_declared;
    IF held IS DISTINCT FROM wanted THEN
        IF present THEN
            EXECUTE format('ALTER TABLE %I DROP COLUMN %I', tbl, col);
        END IF;
        EXECUTE format('ALTER TABLE %I ADD COLUMN %I %s GENERATED ALWAYS AS (%s) STORED', tbl, col, typ, expr);
    END IF;
END
$$fn$$;

-- An instant in the document is read only when it is written as ISO 8601 with an explicit offset
-- (`2026-11-10T09:30:00.123456Z`, `...+01:00`), as the store writes every instant it stamps (the database's clock, aware).
-- Such a text names one instant whatever the session's TimeZone or DateStyle, so the cast below is truly immutable, which
-- a generated column needs: a text of any other shape (no offset, `now`, a day-first date) would depend on the session,
-- so it reads as no instant (NULL: it sorts last and falls outside every range) rather than as a guess.
SELECT annotator_declare_function('annotator_instant', 'text', 'timestamptz', $$body$$SELECT CASE WHEN $$1 ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}(:?[0-9]{2})?)$$' THEN $$1::timestamptz END$$body$$);
SELECT annotator_declare_generated('tasks', 'dataset', 'text', $$x$$document #>> '{source,where}'$$x$$);
-- The table of the dataset the item was read from, by its qualified name; NULL for an item that records none, which is a row
-- of the dataset's default search's (`annotator.corpus.Corpus.items_table`).
SELECT annotator_declare_generated('tasks', 'item_table', 'text', $$x$$document #>> '{source,table}'$$x$$);
-- The unit an item's work is held on (its source's first key), which a find-similar narrows a listing to.
SELECT annotator_declare_generated('tasks', 'unit', 'text', $$x$$document #>> '{source,keys,0}'$$x$$);
-- Which replica of its group a task is (`{group}-r{k}` gives `k`), empty for an item that is no replica: a project's
-- unit is one item, and on a consensus project one of each replica.
SELECT annotator_declare_generated('tasks', 'replica', 'text', $$x$$coalesce(substr(document ->> 'task_id', length(document ->> 'replica_of') + 3), '')$$x$$);
SELECT annotator_declare_generated('tasks', 'submitted_by', 'text', $$x$$document ->> 'submitted_by'$$x$$);
SELECT annotator_declare_generated('tasks', 'reviewed_by', 'text', $$x$$document ->> 'reviewed_by'$$x$$);
SELECT annotator_declare_generated('tasks', 'review_action', 'text', $$x$$document ->> 'review_action'$$x$$);
SELECT annotator_declare_generated('tasks', 'holders', 'jsonb', $$x$$coalesce(document -> 'holders', '[]'::jsonb)$$x$$);
SELECT annotator_declare_generated('tasks', 'predicted', 'jsonb', $$x$$jsonb_path_query_array(document, '$$.prediction[*].label')$$x$$);
SELECT annotator_declare_generated('tasks', 'sent_at', 'timestamptz', $$x$${{annotator_instant}}(document ->> 'sent_at')$$x$$);
SELECT annotator_declare_generated('tasks', 'submitted_at', 'timestamptz', $$x$${{annotator_instant}}(document ->> 'submitted_at')$$x$$);
SELECT annotator_declare_generated('tasks', 'reviewed_at', 'timestamptz', $$x$${{annotator_instant}}(document ->> 'reviewed_at')$$x$$);
-- The last transition's instant, or the send's for an item nobody has touched.
SELECT annotator_declare_generated('tasks', 'updated_at', 'timestamptz', $$x$$coalesce(
    {{annotator_instant}}(jsonb_path_query_first(document, '$$.transitions[last].at') #>> '{}'), {{annotator_instant}}(document ->> 'sent_at')
)$$x$$);
-- The filter by dataset offers the project's datasets (`SELECT DISTINCT dataset … WHERE project_id`): read off this
-- index rather than the project's rows. The listing's other filters and sorts read the project's rows through
-- `tasks_of_project` (measured on 100,000 items in one project: tens of milliseconds a statement, `task_query`).
CREATE INDEX IF NOT EXISTS tasks_by_dataset ON tasks (project_id, dataset);
CREATE INDEX IF NOT EXISTS tasks_of_group ON tasks (project_id, replica_of, task_id) WHERE replica_of IS NOT NULL;

-- One draft per task: its work in progress, the whole shape set, replaced on each save, guarded by its revision.
CREATE TABLE IF NOT EXISTS drafts (
    task_id  text PRIMARY KEY REFERENCES tasks (task_id) ON DELETE CASCADE,
    revision integer NOT NULL,
    document jsonb   NOT NULL
);
-- The classes the draft's shapes carry, for the data manager's filter by class (generated as the task's columns are).
SELECT annotator_declare_generated('drafts', 'labels', 'jsonb', $$x$$jsonb_path_query_array(document, '$$.shapes[*].label')$$x$$);
-- Whether the draft holds any work (a shape or a link): what a browse of the labeled items filters on.
SELECT annotator_declare_generated('drafts', 'has_work', 'boolean', $$x$$jsonb_path_exists(document, '$$.shapes[0]') OR jsonb_path_exists(document, '$$.links[0]')$$x$$);
-- The draft's whole-item tags (its `tag` shapes) as a listing answers them for a bulk label (`task_query.work_of`), in the
-- draft's order: each one's id and class, whether it carries more than its class (text, attributes, or a link to or from
-- it), which a new label would discard, whether it is a proposal no person has kept yet (a `prediction`), whether a
-- model's automatic acceptance took it (ADR 0031), and for either the model, its version and its score that made it, so a
-- listing says who proposed or accepted it for as long as it is so. Only these,
-- so a tag-heavy draft's row grows by a few dozen bytes a tag, never by a second copy of its shapes. The links' ends are
-- read once, as a set, so a draft at its caps costs one pass over its links, not one per tag.
SELECT annotator_declare_function('annotator_work_tags', 'jsonb', 'jsonb', $$body$$WITH ends AS (
         SELECT end_id FROM jsonb_array_elements(coalesce($$1 -> 'links', '[]'::jsonb)) AS l(link),
             LATERAL (VALUES (link ->> 'from_shape'), (link ->> 'to_shape')) AS v(end_id)
     )
     SELECT coalesce(jsonb_agg(jsonb_build_object(
         'id', t ->> 'shape_id',
         'label', t -> 'label',
         'detailed', coalesce(t ->> 'text', '') <> ''
             OR coalesce(t -> 'attributes', '{}'::jsonb) NOT IN ('{}'::jsonb, 'null'::jsonb)
             OR (t ->> 'shape_id') IN (SELECT end_id FROM ends),
         'prediction', coalesce(t ->> 'status', '') = 'prediction',
         'auto_accepted', coalesce((t ->> 'auto_accepted')::boolean, false),
         'proposed_by', CASE WHEN (coalesce(t ->> 'status', '') = 'prediction' OR coalesce((t ->> 'auto_accepted')::boolean, false))
             AND coalesce(t ->> 'source', '') LIKE 'model:%'
             THEN jsonb_build_object('model', substr(t ->> 'source', 7), 'version', t -> 'model_version', 'score', t -> 'confidence')
         END
     ) ORDER BY n), '[]'::jsonb)
     FROM jsonb_array_elements(coalesce($$1 -> 'shapes', '[]'::jsonb)) WITH ORDINALITY AS e(t, n)
     WHERE t ->> 'shape_type' = 'tag'$$body$$);
SELECT annotator_declare_generated('drafts', 'work_tags', 'jsonb', $$x$${{annotator_work_tags}}(document)$$x$$);
-- The beginning of the item's own text (its `text` shape with no parent that holds its dataset row's text once corrected,
-- `source: dataset`), so a listing says what an item's text now reads without reading its draft: at most 500 characters,
-- more than a grid cell shows; NULL while no shape holds it.
SELECT annotator_declare_function('annotator_own_text', 'jsonb', 'text', $$body$$SELECT left(t ->> 'text', 500)
     FROM jsonb_array_elements(coalesce($$1 -> 'shapes', '[]'::jsonb)) AS e(t)
     WHERE t ->> 'shape_type' = 'text' AND coalesce(t ->> 'parent_id', '') = '' AND t ->> 'source' = 'dataset'
     LIMIT 1$$body$$);
SELECT annotator_declare_generated('drafts', 'own_text', 'text', $$x$${{annotator_own_text}}(document)$$x$$);

-- How many proposals the draft holds that no person kept or removed (shapes of any type whose status is `prediction`):
-- what a listing says of an item, since an item holding one cannot be submitted (ADR 0019).
SELECT annotator_declare_generated('drafts', 'proposals', 'integer', $$x$$jsonb_array_length(jsonb_path_query_array(document, '$$.shapes[*] ? (@.status == "prediction")'))$$x$$);

-- The functions no column calls any more: the earlier bodies of each.
SELECT annotator_drop_superseded('annotator_instant');
SELECT annotator_drop_superseded('annotator_work_tags');
-- A column a development build once carried (each tag shape whole) and nothing reads.
ALTER TABLE drafts DROP COLUMN IF EXISTS tags;
-- Every draft names the label format it is written in (`annotator.projects.label_format`), and the store reads only its
-- own. A draft that names none was written in version 1, the format every draft had before the version was named, so
-- this run names it; the check then holds every draft written after it to name one.
UPDATE drafts SET document = jsonb_set(document, '{format_version}', '1') WHERE NOT document ? 'format_version';
ALTER TABLE drafts DROP CONSTRAINT IF EXISTS drafts_name_their_label_format;
ALTER TABLE drafts ADD CONSTRAINT drafts_name_their_label_format CHECK (document ? 'format_version');

-- Each task's last saves: who saved each revision and when, how many shapes it left, and what undoes it (the shapes as
-- they were before it for every shape it changed or removed, the ids it added, and the links before it when it changed
-- them), written in the transaction that writes the revision. A past save is rebuilt from the draft by undoing the saves
-- after it (`annotator.state.store.AnnotatorStore.draft_at`). Bounded per task in saves and in bytes
-- (`MAX_DRAFT_HISTORY`, `MAX_HISTORY_BYTES`): the oldest past the bound is deleted in that same transaction.
CREATE TABLE IF NOT EXISTS draft_history (
    task_id  text        NOT NULL REFERENCES tasks (task_id) ON DELETE CASCADE,
    revision integer     NOT NULL,
    saved_at timestamptz NOT NULL,
    author   text        NOT NULL,
    shapes   integer     NOT NULL,
    bytes    integer     NOT NULL,
    undo     jsonb       NOT NULL,
    PRIMARY KEY (task_id, revision)
);

-- Label format 2 holds a shape's time as two whole units of its media and their time base (`time_start`, `time_end`,
-- `time_base`; `workbench.media_time`), where format 1 held float32 seconds (`t_start`, `t_end`). A shape of format 1
-- that was placed in time keeps its moment, in microseconds (the time base 1/1000000, which holds every float32 second
-- to its own resolution, about 1 ms at 3 hours): a recording's region (`segment`), and a film's drawn shape, which the
-- canvas pinned to the frame it was drawn on. Every other shape has no time, and the zero format 1 wrote for each goes:
-- a tag or a text row, any shape of a picture or a text, and a recording's shape that is no region. A microsecond row
-- is read in its item's own time base, at the nearest unit, wherever the annotator knows that base
-- (`annotator.item_time`). Moved wherever a shape is kept: the drafts, the saves their history can undo to, and a
-- task's predictions. Each statement moves only what is still in format 1, so a run over a database already moved
-- changes nothing.
CREATE OR REPLACE FUNCTION annotator_shapes_in_label_format_2(shapes jsonb, kind text) RETURNS jsonb
    LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$fn$$
    SELECT coalesce(jsonb_agg(CASE
        WHEN jsonb_typeof(s -> 't_start') = 'number' AND jsonb_typeof(s -> 't_end') = 'number'
            AND ((kind = 'audio' AND s ->> 'shape_type' = 'segment') OR (kind = 'video' AND s ->> 'shape_type' NOT IN ('tag', 'text')))
            THEN (s - 't_start' - 't_end') || jsonb_build_object(
                'time_start', round((s ->> 't_start')::numeric * 1000000)::bigint,
                'time_end', round((s ->> 't_end')::numeric * 1000000)::bigint,
                'time_base', jsonb_build_object('num', 1, 'den', 1000000))
        ELSE s - 't_start' - 't_end'
    END ORDER BY n), '[]'::jsonb)
    FROM jsonb_array_elements(coalesce(shapes, '[]'::jsonb)) WITH ORDINALITY AS e(s, n)
$$fn$$;
UPDATE drafts d SET document = jsonb_set(
        jsonb_set(d.document, '{shapes}', annotator_shapes_in_label_format_2(d.document -> 'shapes', t.document #>> '{media,kind}')),
        '{format_version}', '2')
    FROM tasks t WHERE t.task_id = d.task_id AND d.document ->> 'format_version' = '1';
UPDATE draft_history h SET undo = jsonb_set(h.undo, '{restore}',
        annotator_shapes_in_label_format_2(h.undo -> 'restore', t.document #>> '{media,kind}'))
    FROM tasks t WHERE t.task_id = h.task_id AND jsonb_path_exists(h.undo, '$$.restore[*] ? (exists(@.t_start) || exists(@.t_end))');
UPDATE tasks t SET document = jsonb_set(t.document, '{prediction}',
        annotator_shapes_in_label_format_2(t.document -> 'prediction', t.document #>> '{media,kind}'))
    WHERE jsonb_path_exists(t.document, '$$.prediction[*] ? (exists(@.t_start) || exists(@.t_end))');

-- Label format 3 carries a label's class in the wire table and the published table as a dictionary of its names; a draft
-- holds each shape's class as its name, as in format 2, so a draft of format 2 is one of format 3 with its version named.
UPDATE drafts SET document = jsonb_set(document, '{format_version}', '3') WHERE document ->> 'format_version' = '2';

-- Label format 4 holds a brush mask as its run lengths and its height and width (`mask`, `mask_height`, `mask_width`;
-- `annotator.projects.masks`) where format 3 held a PNG `data:` URL, and format 3 took any text as a mask. SQL cannot
-- decode a PNG, nor sum a mask's counts, so the migration Job turns every picture into run lengths and holds every stored
-- mask to what format 4's doors hold it to (`check_mask_fields`) before it applies this script, in the same transaction
-- (`annotator.state.png_masks`), wherever one is kept: the drafts, the saves their history can undo to, and a task's
-- pre-annotations. A pod reads a stored mask without checking it again, so this script refuses to name format 4 while a
-- mask kept anywhere is not one in the parts SQL can read: counts of COCO's characters (`0` to `o`) beside a height and
-- a width of 1 to 8192, or no mask and no size.
DO $$do$$
DECLARE
    unheld text := '$$[*] ? (((@.mask.type() == "string" && @.mask != "") && !(@.mask like_regex "^[0-o]+$$" '
        '&& @.mask_height.type() == "number" && @.mask_height >= 1 && @.mask_height <= 8192 '
        '&& @.mask_width.type() == "number" && @.mask_width >= 1 && @.mask_width <= 8192)) '
        '|| ((!exists(@.mask) || @.mask == null || @.mask == "") && (@.mask_height != null || @.mask_width != null)))';
BEGIN
    IF EXISTS (SELECT 1 FROM drafts WHERE jsonb_path_exists(document -> 'shapes', unheld::jsonpath))
        OR EXISTS (SELECT 1 FROM draft_history WHERE jsonb_path_exists(undo -> 'restore', unheld::jsonpath))
        OR EXISTS (SELECT 1 FROM tasks WHERE jsonb_path_exists(document -> 'prediction', unheld::jsonpath)) THEN
        RAISE EXCEPTION 'a stored mask is not one label format 4 holds: the migration Job moves and checks each before this script (annotator.state.png_masks)';
    END IF;
END
$$do$$;
UPDATE drafts SET document = jsonb_set(document, '{format_version}', '4') WHERE document ->> 'format_version' = '3';

-- Label format 5 publishes each label's path of classes beside its class; a draft holds a shape's class as its name, as in
-- format 4, so a draft of format 4 is one of format 5 with its version named.
UPDATE drafts SET document = jsonb_set(document, '{format_version}', '5') WHERE document ->> 'format_version' = '4';

-- A class may stand under another and take from it whether it carries text, where it says nothing itself. An earlier
-- release wrote a class that said nothing as one that carries none (`transcribe: false`), and wrote no `parent`: such a
-- class says nothing again, in every project and in every item's captured copy.
CREATE OR REPLACE FUNCTION annotator_classes_say_only_what_was_said(classes jsonb) RETURNS jsonb
    LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$fn$$
    SELECT coalesce(jsonb_agg(CASE WHEN NOT c ? 'parent' AND c -> 'transcribe' = 'false'::jsonb THEN c - 'transcribe' ELSE c END ORDER BY n), '[]'::jsonb)
    FROM jsonb_array_elements(classes) WITH ORDINALITY AS e(c, n)
$$fn$$;
UPDATE projects SET document = jsonb_set(document, '{ontology,classes}', annotator_classes_say_only_what_was_said(document #> '{ontology,classes}'))
    WHERE jsonb_path_exists(document, '$$.ontology.classes[*] ? (@.transcribe == false && !exists(@.parent))');
UPDATE tasks SET document = jsonb_set(document, '{ontology,classes}', annotator_classes_say_only_what_was_said(document #> '{ontology,classes}'))
    WHERE jsonb_path_exists(document, '$$.ontology.classes[*] ? (@.transcribe == false && !exists(@.parent))');

-- An ontology names no kind of media: what an item can be marked with is its own media's to say, held against the classes
-- when it is sent (`annotator.projects.ontology.unmarkable`). An earlier release stored one, `modality`, which nothing
-- read, and an ontology with a field its model does not know is refused whole, so it goes from every project and from
-- every item's captured copy.
UPDATE projects SET document = document #- '{ontology,modality}' WHERE document -> 'ontology' ? 'modality';
UPDATE tasks SET document = document #- '{ontology,modality}' WHERE document -> 'ontology' ? 'modality';
ALTER TABLE projects DROP CONSTRAINT IF EXISTS projects_ontology_names_no_media;
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_ontology_names_no_media;

-- A PROJECT'S CLASSES ARE STORED ONCE A VERSION, and what is labeled by them names the version. Every change of a
-- project's labels is a version, named by its content, so the same classes set again are the same version and a version
-- is never changed. A project names the one it has now (`ontology_version`). A task names one from the moment somebody
-- starts it, and keeps it; one nobody has started names none and is read with its project's, so a change of the labels
-- reaches it without a write (`annotator.state.store`).
CREATE OR REPLACE FUNCTION annotator_ontology_version(ontology jsonb) RETURNS text
    LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$fn$$ SELECT left(encode(sha256(convert_to(ontology::text, 'UTF8')), 'hex'), 32) $$fn$$;
CREATE TABLE IF NOT EXISTS ontologies (
    project_id text  NOT NULL REFERENCES projects (project_id) ON DELETE CASCADE,
    version    text  NOT NULL,
    document   jsonb NOT NULL,
    PRIMARY KEY (project_id, version),
    CHECK (version = annotator_ontology_version(document))
);
ALTER TABLE projects ADD COLUMN IF NOT EXISTS ontology_version text;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS ontology_version text;
-- An earlier release held a copy of the classes in the document of every project and every task. Each becomes the version
-- it is a copy of; a task nobody has started (`_UNSTARTED`, `annotator.state.store`) follows its project, whose classes
-- its copy was kept equal to. A document from before projects had classes is read as one with none, as it was.
INSERT INTO ontologies (project_id, version, document)
    SELECT DISTINCT ON (project_id, version) project_id, annotator_ontology_version(copy) AS version, copy FROM (
        SELECT project_id, coalesce(document -> 'ontology', '{}') AS copy FROM projects WHERE ontology_version IS NULL
        UNION ALL
        SELECT t.project_id, coalesce(t.document -> 'ontology', '{}') FROM tasks t WHERE t.ontology_version IS NULL
            AND (t.state <> 'unassigned' OR jsonb_array_length(t.holders) > 0 OR EXISTS (SELECT 1 FROM drafts d WHERE d.task_id = t.task_id))
    ) copies
    ON CONFLICT DO NOTHING;
UPDATE projects SET ontology_version = annotator_ontology_version(coalesce(document -> 'ontology', '{}')), document = document - 'ontology'
    WHERE ontology_version IS NULL;
UPDATE tasks t SET ontology_version = annotator_ontology_version(coalesce(t.document -> 'ontology', '{}')), document = t.document - 'ontology'
    WHERE t.ontology_version IS NULL
        AND (t.state <> 'unassigned' OR jsonb_array_length(t.holders) > 0 OR EXISTS (SELECT 1 FROM drafts d WHERE d.task_id = t.task_id));
UPDATE tasks SET document = document - 'ontology' WHERE document ? 'ontology';
ALTER TABLE projects ALTER COLUMN ontology_version SET NOT NULL;
ALTER TABLE projects DROP CONSTRAINT IF EXISTS projects_ontology_version_kept;
ALTER TABLE projects ADD CONSTRAINT projects_ontology_version_kept FOREIGN KEY (project_id, ontology_version) REFERENCES ontologies (project_id, version);
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_ontology_version_kept;
ALTER TABLE tasks ADD CONSTRAINT tasks_ontology_version_kept FOREIGN KEY (project_id, ontology_version) REFERENCES ontologies (project_id, version);
-- A started task that named no version would be judged by whatever classes its project has later.
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_started_with_a_version;
ALTER TABLE tasks ADD CONSTRAINT tasks_started_with_a_version
    CHECK (ontology_version IS NOT NULL OR (state = 'unassigned' AND jsonb_array_length(coalesce(document -> 'holders', '[]')) = 0));
-- While an earlier release's pods still serve beside this schema they find no classes in a document: whatever they would
-- write of a project or a task by that carries a copy of its own, and is refused.
ALTER TABLE projects DROP CONSTRAINT IF EXISTS projects_hold_no_classes;
ALTER TABLE projects ADD CONSTRAINT projects_hold_no_classes CHECK (NOT document ? 'ontology');
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_hold_no_classes;
ALTER TABLE tasks ADD CONSTRAINT tasks_hold_no_classes CHECK (NOT document ? 'ontology');

-- A judge's verdict on one submission (`annotator.judgement`, ADR 0026): what a model the project names disagreed with
-- among the labels submitted, and what the reviewer then decided. A row of its own, written beside the task and never to
-- it: no item moves because of a judge. One per submission (the task and the instant it was submitted), so a resubmitted
-- item has none until it is judged again, and each submission's verdict stays with its reviewer's decision.
CREATE TABLE IF NOT EXISTS judgements (
    task_id      text        NOT NULL REFERENCES tasks (task_id) ON DELETE CASCADE,
    submitted_at timestamptz NOT NULL,
    -- Whether the judge disagreed with anything: what the review list orders by.
    flagged      boolean     NOT NULL,
    document     jsonb       NOT NULL,
    PRIMARY KEY (task_id, submitted_at)
);

-- A sampling score on one item (`annotator.sampling`, ADR 0034): what the model a project samples by said of it, read
-- from its dataset's score column or asked of the model endpoint, in a person's request. A row of its own, written
-- beside the task and never to it: no item moves, is claimed or has its draft changed because of a score. One per task,
-- replaced when a model other than the one that gave it scores the item again; a row of a model other than the
-- project's `sampling_model` of now is read as no score (`task_query`).
CREATE TABLE IF NOT EXISTS samplings (
    task_id  text PRIMARY KEY REFERENCES tasks (task_id) ON DELETE CASCADE,
    model    text NOT NULL,
    -- How unsure the model is of the item, 1 less its confidence: what least-sure orders by. NULL where it proposed
    -- nothing the item's classes take.
    doubt    real,
    document jsonb NOT NULL
);

-- How unlike the project's labelled items one item is (`annotator.sampling`, ADR 0034): the cosine distance from its
-- embedding to the nearest labelled item's, measured in a person's request. What least-alike orders by. One per task,
-- replaced each time the item is measured again; written beside the task and never to it, as a score is.
CREATE TABLE IF NOT EXISTS novelties (
    task_id  text PRIMARY KEY REFERENCES tasks (task_id) ON DELETE CASCADE,
    novelty  real NOT NULL,
    document jsonb NOT NULL
);

-- Every proposal the workbench asked a model for on an item (the assist door), under the id it gave it, until a save
-- brings it onto the item's work (`annotator.projects.issued`): a row naming a model is admitted only where its id was
-- issued here by that model, at that version and score. Kept once a save brought it (a revert that brings the row back
-- is judged against it again); an issue no save brought within a day is dropped.
CREATE TABLE IF NOT EXISTS issued_proposals (
    task_id     text        NOT NULL REFERENCES tasks (task_id) ON DELETE CASCADE,
    proposal_id text        NOT NULL,
    answer_id   text        NOT NULL,
    issued_at   timestamptz NOT NULL,
    document    jsonb       NOT NULL,
    PRIMARY KEY (task_id, proposal_id)
);
CREATE INDEX IF NOT EXISTS issued_proposals_by_age ON issued_proposals (issued_at);
CREATE INDEX IF NOT EXISTS issued_proposals_by_answer ON issued_proposals (task_id, answer_id);

-- Every proposal a model made on an item of a project (`annotator.state.store._record_proposals`, ADR 0028): its model,
-- version and score, kept from the save that brought it, so what became of it is read later from the item's draft
-- (`annotator.state.outcomes`): still waiting, kept, changed, removed, or accepted automatically. A proposal a later ask
-- of the same model replaced is forgotten, since no person decided it. Written beside the task and never to it.
CREATE TABLE IF NOT EXISTS model_proposals (
    task_id     text        NOT NULL REFERENCES tasks (task_id) ON DELETE CASCADE,
    shape_id    text        NOT NULL,
    project_id  text        NOT NULL REFERENCES projects (project_id) ON DELETE CASCADE,
    model       text        NOT NULL,
    -- '' for a proposal that named no version (a save refuses one, so none is expected).
    version     text        NOT NULL,
    score       real,
    proposed_at timestamptz NOT NULL,
    PRIMARY KEY (task_id, shape_id)
);
-- A project's outcomes are read per model version.
CREATE INDEX IF NOT EXISTS model_proposals_of_project ON model_proposals (project_id, model, version);

-- What sampling proposed one person to send to a project (`annotator.sampling.Proposal`, ADR 0035): the send that names
-- it stamps each item from this row. A day's worth is kept; an older one is removed when the project's next is written.
CREATE TABLE IF NOT EXISTS sampling_proposals (
    proposal_id text PRIMARY KEY,
    project_id  text NOT NULL REFERENCES projects (project_id) ON DELETE CASCADE,
    proposed_by text NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    document    jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS sampling_proposals_by_project ON sampling_proposals (project_id, created_at);

-- A project's exports (`annotator.projects.models.ProjectExport`, ADR 0039), a row each and not a part of the project's
-- document, so the run that writes one renews its hold on it and records each batch without locking the project. A run
-- claims an export in one statement against the database clock, as it claims a publish, and `attempts` counts the claims
-- since a batch was last written or a person last started it: one claimed a few times with nothing written between is
-- ended as failed (`annotator.projects.runner`).
CREATE TABLE IF NOT EXISTS exports (
    export_id   text        PRIMARY KEY,
    project_id  text        NOT NULL REFERENCES projects (project_id) ON DELETE CASCADE,
    state       text        NOT NULL,
    exported_at timestamptz NOT NULL,
    attempts    integer     NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    owner       text,
    lease_until timestamptz,
    document    jsonb       NOT NULL,
    CHECK ((owner IS NULL) = (lease_until IS NULL)),
    CHECK (owner IS NULL OR state = 'writing')
);
ALTER TABLE exports DROP CONSTRAINT IF EXISTS exports_state_known;
ALTER TABLE exports ADD CONSTRAINT exports_state_known CHECK (state IN ($export_states));
CREATE INDEX IF NOT EXISTS exports_of_project ON exports (project_id, exported_at);
CREATE INDEX IF NOT EXISTS exports_to_write ON exports (lease_until) WHERE state = 'writing';
ALTER TABLE projects ADD COLUMN IF NOT EXISTS publish_attempts integer NOT NULL DEFAULT 0;
-- An earlier release held a project's exports in its document, and wrote each in the request that asked for it. Each
-- becomes its row. One not written to its end was planned as that release planned, which no run goes on from: it is ended,
-- and a new export takes its place.
INSERT INTO exports (export_id, project_id, state, exported_at, document)
    SELECT e ->> 'export_id', p.project_id, CASE WHEN e ->> 'state' = 'writing' THEN 'failed' ELSE e ->> 'state' END, (e ->> 'exported_at')::timestamptz,
        (e - 'holder' - 'lease_until') || '{"resumable": false}' || CASE WHEN e ->> 'state' = 'writing' THEN jsonb_build_object(
            'state', 'failed', 'finished_at', now(), 'error',
            'The workbench was updated while this export was being written. Export again to start a new one.')
            WHEN e ->> 'state' = 'failed' THEN jsonb_build_object('error', coalesce((e ->> 'error') || '. ', '') || 'Export again to start a new one.')
            ELSE '{}' END
    FROM projects p CROSS JOIN LATERAL jsonb_array_elements(coalesce(p.document -> 'exports', '[]')) e
    ON CONFLICT DO NOTHING;
UPDATE projects SET document = document - 'exports' WHERE document ? 'exports';
-- A publish an earlier release planned says neither where its batches start nor what its table says. With nothing sent,
-- it is planned again and goes on under its own id; recorded as published, it has nothing left to write. With a batch
-- sent, it is given up as a person would give it up: what it wrote stays, named on the project, which says so and is
-- published again under a new id.
UPDATE projects SET document = jsonb_set(document, '{pending_writes}', 'null')
    WHERE document -> 'pending_writes' -> 'planned' IS NOT NULL AND NOT document -> 'pending_writes' ? 'metadata'
        AND (NOT jsonb_path_exists(document, '$$.pending_writes.planned[*] ? (@.first_sent_at != null)') OR document -> 'published' ->> 'publish_id' IS NOT NULL);
UPDATE projects SET state = 'publish_failed', publish_owner = NULL, publish_lease_until = NULL, document = document || jsonb_build_object(
        'state', 'publish_failed',
        'publish_error', 'The workbench was updated while this publish was partly written, so it was given up. What it wrote stays in '
            || (document #>> '{pending_writes,table_id}') || '. Publish again to write a new table.',
        'pending_writes', NULL, 'pending_publish_id', NULL, 'pending_publish_at', NULL, 'pending_target_namespace', NULL,
        'publish_progress', NULL, 'publish_progress_at', NULL,
        'abandoned_publishes', coalesce(document -> 'abandoned_publishes', '[]') || jsonb_build_object(
            'publish_id', document -> 'pending_publish_id', 'table_id', document #> '{pending_writes,table_id}',
            'version', (SELECT max((b ->> 'version')::bigint) FROM jsonb_array_elements(document #> '{pending_writes,planned}') b),
            'batches_written', (SELECT count(b ->> 'version') FROM jsonb_array_elements(document #> '{pending_writes,planned}') b),
            'batches', document #> '{pending_writes,batches}', 'abandoned_at', now(), 'abandoned_by', 'system'))
    WHERE document -> 'pending_writes' -> 'planned' IS NOT NULL AND NOT document -> 'pending_writes' ? 'metadata';
-- Beside this schema a pod of the earlier release would begin an export in the project's document, where no run finds it,
-- or plan a publish without what a run goes on from. Either is refused; the empty list such a pod writes with every
-- project says nothing, and goes at the next write of a pod of this release.
ALTER TABLE projects DROP CONSTRAINT IF EXISTS projects_hold_no_exports;
ALTER TABLE projects ADD CONSTRAINT projects_hold_no_exports CHECK (coalesce(document -> 'exports', '[]') = '[]');
ALTER TABLE projects DROP CONSTRAINT IF EXISTS projects_plan_says_its_table;
ALTER TABLE projects ADD CONSTRAINT projects_plan_says_its_table
    CHECK (coalesce(document -> 'pending_writes', 'null') = 'null' OR document -> 'pending_writes' ? 'metadata');

-- Each task's state as a reader sees it: a claim past its expiry is unassigned. `annotator.projects.machines.lapse_expired_claim`
-- is the same rule on a document, and `annotator.state.task_query` the same rule over the listing's columns. The clock is
-- the transaction's (`now()`), so every statement of one repeatable-read answer reads a lapse at one instant.
CREATE OR REPLACE VIEW task_states AS
SELECT task_id,
       project_id,
       CASE WHEN state = 'claimed' AND lease_expires_at <= now() THEN 'unassigned' ELSE state END AS state
FROM tasks;

-- The name each person's own verified token carried the last time they wrote through a door (`annotator.people`): what
-- the app shows for a principal, the principal itself its tooltip. Never a name a request body states. Bounded where it
-- is read from the token (`people.display_name`) and again here.
CREATE TABLE IF NOT EXISTS people (
    principal text        PRIMARY KEY CHECK (char_length(principal) BETWEEN 1 AND 512),
    name      text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
    seen_at   timestamptz NOT NULL
);

-- A saved view its owner shared by its link (ADR 0022, `annotator.api.v1.endpoints.views`): a dataset's arrangement,
-- set-ups and search as the app keeps them, opaque here and checked by the app as it applies them. Opening it is a read
-- of `dataset` under the reader's own rights; the row grants nothing. Deleted when its owner stops sharing it.
CREATE TABLE IF NOT EXISTS shared_views (
    view_id   text        PRIMARY KEY CHECK (char_length(view_id) BETWEEN 1 AND 64),
    owner     text        NOT NULL CHECK (char_length(owner) BETWEEN 1 AND 512),
    dataset   text        NOT NULL CHECK (char_length(dataset) BETWEEN 1 AND 512),
    name      text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
    snapshot  jsonb       NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
    shared_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS shared_views_of_owner ON shared_views (owner, dataset, shared_at);

-- A dataset's descriptor as a person who may write every table it names set it (`annotator.api.v1.endpoints.descriptors`,
-- `workbench.descriptors`): their answers, the descriptor built from them, and the identity each named table had, as one
-- document. Every service reads it (the viewer and search as a role that may only select from this table). `revision`
-- is drawn from one sequence, so a record set again after a clear never repeats a revision a reader holds.
CREATE SEQUENCE IF NOT EXISTS descriptor_revisions;
CREATE TABLE IF NOT EXISTS descriptors (
    dataset  text        PRIMARY KEY CHECK (char_length(dataset) BETWEEN 1 AND 512),
    source   text        NOT NULL CHECK (char_length(source) BETWEEN 1 AND 64),
    revision bigint      NOT NULL CHECK (revision >= 1),
    set_by   text        NOT NULL CHECK (char_length(set_by) BETWEEN 1 AND 512),
    set_at   timestamptz NOT NULL,
    document jsonb       NOT NULL CHECK (jsonb_typeof(document) = 'object')
);

-- Each DPoP proof any replica of any service accepted, until it can no longer be replayed (`workbench.governed.proof_records`):
-- a proof's first use is an insert this key refuses a second time, so a proof used at one replica is refused at every
-- other. Keyed by the person whose token it travelled with, so one person cannot refuse another's proof by sending its
-- `jti` first. Each service records as a role of its own, granted INSERT, DELETE and a read of `expires_at` alone (the
-- sweep's condition); the request role holds nothing here.
CREATE TABLE IF NOT EXISTS dpop_proofs (
    person     text        NOT NULL CHECK (char_length(person) BETWEEN 1 AND 512),
    jti        text        NOT NULL CHECK (char_length(jti) BETWEEN 1 AND 256),
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (person, jti)
);
CREATE INDEX IF NOT EXISTS dpop_proofs_by_expiry ON dpop_proofs (expires_at);

-- A project holds one item of a row: of a unit of one table of a dataset (and on a consensus project one of each replica),
-- since one key in two of its tables is two rows. A send of a row the project already holds adds nothing
-- (`AnnotatorStore.send_tasks`, `ON CONFLICT DO NOTHING`), an item that records no table being a row of the default
-- search's, which only the send can name. The dataset is
-- the item's own name for it, canonical: a send writes the dataset an item comes from into its source
-- (`annotator.corpus.item_dataset`: its `where`, else the deployment's default), and an item an earlier release sent
-- naming none is given the deployment's default here (`annotator.default_dataset`, which the migration sets for this
-- transaction), so "the default" and the default's name are one value. Applied last, once every table it reads exists.
UPDATE tasks SET document = jsonb_set(document, '{source,where}', to_jsonb(current_setting('annotator.default_dataset', true)))
WHERE dataset IS NULL AND unit IS NOT NULL AND coalesce(current_setting('annotator.default_dataset', true), '') <> '';
-- Sends made before the rule could add an item of a row twice. Once, before the rule is first enforced, those are
-- settled without losing anyone's work: of each project's items of one row (items that are no replica), the duplicates
-- that carry nothing (open, never held, never submitted, no draft, no score, no novelty, no verdict) are removed, the
-- oldest kept where none carries anything; every one that carries something stays, and the ones past the first are
-- numbered (`unit_twin` 1, 2, …) so they stay listed until a manager removes one. A send always writes twin 0.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS unit_twin integer NOT NULL DEFAULT 0;
DROP INDEX IF EXISTS tasks_by_unit;
DO $$do$$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE tablename = 'tasks' AND indexname IN ('tasks_one_item_per_row', 'tasks_one_item_per_table_row')) THEN
        WITH carried AS (
            SELECT t.task_id, t.project_id, t.dataset, t.unit, t.sent_at,
                (t.state = 'unassigned' AND t.holders = '[]'::jsonb AND t.submitted_by IS NULL
                    AND NOT EXISTS (SELECT 1 FROM drafts d WHERE d.task_id = t.task_id)
                    AND NOT EXISTS (SELECT 1 FROM samplings s WHERE s.task_id = t.task_id)
                    AND NOT EXISTS (SELECT 1 FROM novelties n WHERE n.task_id = t.task_id)
                    AND NOT EXISTS (SELECT 1 FROM judgements j WHERE j.task_id = t.task_id)) AS empty
            FROM tasks t WHERE t.unit IS NOT NULL AND t.replica_of IS NULL
        ), ranked AS (
            SELECT task_id, empty, row_number() OVER (PARTITION BY project_id, dataset, unit ORDER BY empty, sent_at, task_id) AS place FROM carried
        )
        DELETE FROM tasks t USING ranked r WHERE t.task_id = r.task_id AND r.place > 1 AND r.empty;
        UPDATE tasks t SET unit_twin = r.place - 1
        FROM (
            SELECT task_id, row_number() OVER (PARTITION BY project_id, dataset, unit, replica ORDER BY sent_at, task_id) AS place
            FROM tasks WHERE unit IS NOT NULL
        ) r
        WHERE t.task_id = r.task_id AND r.place > 1;
    END IF;
END
$$do$$;
-- The rule told no table of a dataset from another before it counted the item's own.
DROP INDEX IF EXISTS tasks_one_item_per_row;
-- NULLS NOT DISTINCT: an item of no dataset (a deployment with no default) is one item of its unit too. The table by a
-- digest of its name, 16 bytes: an entry holds the longest unit key and dataset beside it (`annotator.text.MAX_UNIT_KEY`).
CREATE UNIQUE INDEX IF NOT EXISTS tasks_one_item_per_table_row ON tasks (project_id, dataset, unit, replica, (md5(item_table)::uuid), unit_twin)
    NULLS NOT DISTINCT WHERE unit IS NOT NULL;

-- The helpers above change tables, and only the role that owns them may: no other role calls them.
REVOKE EXECUTE ON FUNCTION annotator_declare_function(text, text, text, text), annotator_drop_superseded(text),
    annotator_declare_generated(text, text, text, text) FROM PUBLIC;

-- The revision this schema is at, one row, written by the migration in the transaction that applies the schema
-- (`annotator.state.migrate.REVISION`, and the digest of the rendered script), and read by every pod at its start, which
-- refuses a schema behind or ahead of its image. The request role may read it and nothing more.
CREATE TABLE IF NOT EXISTS schema_revision (
    one        boolean     PRIMARY KEY DEFAULT true CHECK (one),
    revision   integer     NOT NULL CHECK (revision >= 1),
    digest     text        NOT NULL,
    applied_at timestamptz NOT NULL
);
