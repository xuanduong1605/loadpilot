-- Name saved analysis threads after their service and result, as new ones are. Only labels change.
WITH analysis AS (
    SELECT turn.conversation_id, turn.record_id, turn.reply_json::json -> 'analysis' AS report
    FROM assistant_turn turn
    WHERE turn.turn_number = 1
      AND turn.prompt IN ('Analyze saved run evidence with AI assistant.', 'Compare saved run evidence with AI assistant.')
), facts AS (
    SELECT analysis.conversation_id,
           COALESCE(NULLIF(regexp_replace(btrim(snapshot.inputs_json::json #>> '{target,name}'), '\s+', ' ', 'g'), ''),
                    'Run ' || left(analysis.record_id::text, 8)) AS service,
           replace(lower(COALESCE(NULLIF(report ->> 'verdict', ''), 'unevaluated')), '_', ' ') AS verdict,
           CASE WHEN json_typeof(report -> 'comparison') = 'object'
                THEN replace(lower(COALESCE(NULLIF(report #>> '{comparison,verdict}', ''), 'unevaluated')), '_', ' ') END AS other_verdict,
           (report #>> '{observations,0,from}')::timestamptz AS observed_at
    FROM analysis
    LEFT JOIN experiment_run run ON run.id = analysis.record_id
    LEFT JOIN experiment_input_snapshot snapshot ON snapshot.id = run.snapshot_id
    WHERE json_typeof(report) = 'object'
), named AS (
    SELECT conversation_id, service,
           ' · ' || upper(left(verdict, 1)) || substr(verdict, 2)
               || COALESCE(' vs ' || upper(left(other_verdict, 1)) || substr(other_verdict, 2), '')
               || COALESCE(' · ' || to_char(observed_at AT TIME ZONE 'UTC', 'DD Mon HH24:MI') || ' UTC', '') AS result
    FROM facts
)
UPDATE assistant_conversation conversation
SET title = CASE WHEN length(service || result) <= 80 THEN service
                 ELSE rtrim(left(service, 79 - length(result))) || '…' END || result
FROM named
WHERE conversation.id = named.conversation_id;
