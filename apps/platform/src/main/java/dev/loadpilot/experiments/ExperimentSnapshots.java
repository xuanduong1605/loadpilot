package dev.loadpilot.experiments;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.*;
import dev.loadpilot.audit.AuditLog;
import dev.loadpilot.scenarios.ScenarioStore;
import dev.loadpilot.shared.Sha256;
import dev.loadpilot.targets.TargetStore;
import jakarta.validation.Valid;
import jakarta.validation.Validator;
import jakarta.validation.constraints.*;
import java.security.*;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.Collection;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.function.Supplier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/experiments")
public class ExperimentSnapshots {
    public record TargetInput(UUID id, String name, String baseUrl, String environment, String namespace,
                              String deployment, String container, long revision) {}
    public record Inputs(String schemaVersion, UUID draftId, long draftRevision, String mode, TargetInput target,
                         ScenarioStore.ApprovedVersion scenario, ExperimentSettingsApi.Settings settings,
                         String loadUnit, String executor, int measurementSeconds, String sloOperator,
                         @JsonInclude(JsonInclude.Include.NON_NULL) ExecutionBounds executionBounds,
                         @JsonInclude(JsonInclude.Include.NON_NULL) Long maximumAttemptSeconds,
                         @JsonInclude(JsonInclude.Include.NON_NULL) Integer reservedAttemptsPerLoad,
                         @JsonInclude(JsonInclude.Include.NON_NULL) LoadProfile loadProfile,
                         @JsonInclude(JsonInclude.Include.NON_NULL) Integer measurementRate,
                         @JsonInclude(JsonInclude.Include.NON_NULL) SloPolicy sloPolicy) {
        void requireCurrentSingleRun() {
            if (!"experiment-input-v5".equals(schemaVersion) || !"SINGLE_RUN".equals(mode))
                throw new ExperimentDrafts.Problem(400, "This execution slice requires a current single-run snapshot.");
        }
    }
    public record Preview(Inputs inputs, String sha256) {}
    public record Finalize(@NotNull @Positive Long revision, @NotNull @Pattern(regexp="[0-9a-f]{64}") String reviewHash,
                           @NotNull @AssertTrue Boolean acknowledged) {}
    public record Snapshot(UUID id, Inputs inputs, String sha256, String createdBy, OffsetDateTime createdAt,
                           boolean runtimeCheckRequired, boolean executionAvailable,
                           @JsonInclude(JsonInclude.Include.NON_NULL) String displayName) {
        public Snapshot(UUID id, Inputs inputs, String sha256, String createdBy, OffsetDateTime createdAt,
                        boolean runtimeCheckRequired, boolean executionAvailable) {
            this(id, inputs, sha256, createdBy, createdAt, runtimeCheckRequired, executionAvailable, null);
        }
    }
    private final Store store;
    public ExperimentSnapshots(Store store) { this.store = store; }
    @GetMapping("/drafts/{id}/review") public Preview preview(@PathVariable UUID id) { return store.preview(id); }
    @PostMapping("/drafts/{id}/finalize") public Snapshot finalizeInputs(@PathVariable UUID id, @Valid @RequestBody Finalize input, Principal actor) {
        return store.finalizeInputs(id, input, actor.getName());
    }
    @GetMapping("/snapshots/{id}") public Snapshot snapshot(@PathVariable UUID id) { return store.get(id); }

    @Service
    public static class Store {
        private final JdbcTemplate db;
        private final ExperimentDrafts.Store drafts;
        private final TargetStore targets;
        private final ScenarioStore scenarios;
        private final ExperimentSettingsApi settings;
        private final Validator validator;
        private final ObjectMapper canonical;
        public Store(JdbcTemplate db, ExperimentDrafts.Store drafts, TargetStore targets, ScenarioStore scenarios,
                     ExperimentSettingsApi settings, Validator validator, ObjectMapper json) {
            this.db = db; this.drafts = drafts; this.targets = targets; this.scenarios = scenarios;
            this.settings = settings; this.validator = validator;
            canonical = json.copy().setConfig(json.getSerializationConfig().with(MapperFeature.SORT_PROPERTIES_ALPHABETICALLY))
                    .enable(SerializationFeature.ORDER_MAP_ENTRIES_BY_KEYS);
        }
        private String encode(Inputs value) {
            try { return canonical.writeValueAsString(value); }
            catch (JsonProcessingException failed) { throw new IllegalStateException("Cannot encode experiment inputs", failed); }
        }
        private void lock(UUID id, boolean exclusive) {
            if (db.query("SELECT id FROM experiment_draft WHERE id=? FOR " + (exclusive ? "UPDATE" : "SHARE"), (row, index) -> row.getObject(1, UUID.class), id).isEmpty())
                throw new ExperimentDrafts.Problem(404, "Experiment draft not found.");
        }
        @Transactional public Preview preview(UUID id) {
            lock(id, false);
            var draft = drafts.get(id);
            if (draft.scenarioId() == null || draft.scenarioVersion() == null) throw new ExperimentDrafts.Problem(400, "Save a scenario and exact script version in this draft before reviewing it.");
            if (!validator.validate(draft.settings()).isEmpty() || !settings.validate(draft.settings()).valid()) throw new ExperimentDrafts.Problem(400, "Draft settings no longer satisfy current validation rules.");
            var bounds = draft.executionBounds();
            if (bounds == null || !validator.validate(bounds).isEmpty()) throw new ExperimentDrafts.Problem(400, "Complete and save explicit generator, precision and execution limits before reviewing inputs.");
            var profile = draft.loadProfile();
            if (profile == null || !validator.validate(profile).isEmpty()) throw new ExperimentDrafts.Problem(400, "Complete and save an explicit load profile before reviewing inputs.");
            var errors = new ArrayList<>(bounds.errors(draft.settings(), profile)); errors.addAll(profile.errors(draft.settings()));
            var slo = draft.sloPolicy();
            if (slo == null || !validator.validate(slo).isEmpty()) throw new ExperimentDrafts.Problem(400, "Complete and save an explicit SLO policy before reviewing inputs.");
            if (slo.resourceConditions() == null) throw new ExperimentDrafts.Problem(400, "Explicitly choose resource conditions or no resource SLO before reviewing inputs.");
            errors.addAll(slo.errors(draft.settings()));
            if (!errors.isEmpty()) throw new ExperimentDrafts.Problem(400, String.join(" ", errors));
            var target = targets.forReview(draft.targetId());
            if (target.archivedAt() != null) throw new ExperimentDrafts.Problem(409, "This system was archived. Choose an active system and save the draft again.");
            var scenario = scenarios.forReview(draft.scenarioId(), draft.scenarioVersion());
            var input = new Inputs("experiment-input-v5", id, draft.revision(), profile.mode().name(),
                    new TargetInput(target.id(), target.name(), target.baseUrl(), target.environment(), target.namespace(), target.deployment(), target.container(), target.revision()),
                    scenario, draft.settings(), "iterations/s", profile.executor(), profile.measurementSeconds(), "<=",
                    bounds, bounds.maximumAttemptSeconds(draft.settings()), bounds.reservedAttemptsPerLoad(draft.settings()), profile, profile.measurementRate(draft.settings()), slo);
            return new Preview(input, Sha256.hex(encode(input)));
        }
        private Inputs verifyInputs(String encoded, String sha256) {
            if (encoded == null || sha256 == null || !Sha256.hex(encoded).equals(sha256))
                throw new ExperimentDrafts.Problem(503, "Stored snapshot integrity verification failed.");
            try { return canonical.readValue(encoded, Inputs.class); }
            catch (JsonProcessingException failed) { throw new IllegalStateException("Cannot read experiment inputs", failed); }
        }
        private RowMapper<Snapshot> mapper() {
            return (row, index) -> {
                String encoded = row.getString("inputs_json");
                String sha256 = row.getString("sha256");
                Inputs inputs = verifyInputs(encoded, sha256);
                return new Snapshot(row.getObject("id", UUID.class), inputs, sha256, row.getString("created_by"), row.getObject("created_at", OffsetDateTime.class), true, false, row.getString("display_name"));
            };
        }
        public Snapshot get(UUID id) {
            return db.query("SELECT * FROM experiment_input_snapshot WHERE id=?", mapper(), id).stream().findFirst()
                    .orElseThrow(() -> new ExperimentDrafts.Problem(404, "Experiment input snapshot not found."));
        }
        /** Loads several snapshots in one query. Each hash is checked when its inputs are read. */
        public Map<UUID, Supplier<Inputs>> inputsById(Collection<UUID> ids) {
            var found = new HashMap<UUID, Supplier<Inputs>>();
            if (ids.isEmpty()) return found;
            db.query("SELECT id,inputs_json,sha256 FROM experiment_input_snapshot WHERE id=ANY(?)", row -> {
                String text = row.getString("inputs_json"), sha256 = row.getString("sha256");
                found.put(row.getObject("id", UUID.class), () -> verifyInputs(text, sha256));
            }, (Object) ids.toArray(UUID[]::new));
            return found;
        }
        @Transactional(readOnly=true) public String canonicalInputs(UUID id){
            return db.query("SELECT inputs_json,sha256 FROM experiment_input_snapshot WHERE id=?",(row,index)->{String text=row.getString("inputs_json");if(!Sha256.hex(text).equals(row.getString("sha256")))throw new ExperimentDrafts.Problem(503,"Stored snapshot integrity verification failed.");return text;},id).stream().findFirst().orElseThrow(()->new ExperimentDrafts.Problem(404,"Experiment input snapshot not found."));
        }
        @Transactional public Snapshot finalizeInputs(UUID id, Finalize request, String actor) {
            if (!Boolean.TRUE.equals(request.acknowledged())) throw new ExperimentDrafts.Problem(400, "Explicit input review is required.");
            lock(id, true);
            var existing = db.query("SELECT * FROM experiment_input_snapshot WHERE draft_id=? AND draft_revision=? AND derived_from_snapshot_id IS NULL", mapper(), id, request.revision());
            if (!existing.isEmpty()) {
                if (!existing.getFirst().sha256().equals(request.reviewHash())) throw new ExperimentDrafts.Problem(409, "This draft revision already has a different input snapshot. Save a new draft revision before finalizing changed inputs.");
                return existing.getFirst();
            }
            var review = preview(id);
            if (review.inputs().draftRevision() != request.revision() || !review.sha256().equals(request.reviewHash()))
                throw new ExperimentDrafts.Problem(409, "Draft, system or script approval changed. Reload and review the effective inputs again.");
            var draft = drafts.get(id);
            UUID snapshotId = UUID.randomUUID();
            db.update("INSERT INTO experiment_input_snapshot(id,draft_id,draft_revision,sha256,inputs_json,display_name,created_by) VALUES (?,?,?,?,?,?,?)",
                    snapshotId, id, request.revision(), review.sha256(), encode(review.inputs()), draft.displayName(), actor);
            AuditLog.record(db, actor, "EXPERIMENT_INPUTS_FINALIZED", "EXPERIMENT", snapshotId);
            return get(snapshotId);
        }

        /**
         * Derives a bounded immutable single-run trial snapshot at a specific steady arrival rate
         * from a finalized adaptive or optimization parent snapshot without mutating the parent.
         */
        @Transactional public Snapshot deriveSingleRunTrial(UUID parentSnapshotId, int trialRate, String label, String actor) {
            var parent = get(parentSnapshotId);
            var base = parent.inputs();
            if (trialRate < base.settings().minimumRate() || trialRate > base.settings().maximumRate()) {
                throw new ExperimentDrafts.Problem(400, "Trial load rate (" + trialRate + ") is outside snapshot bounds ["
                        + base.settings().minimumRate() + ", " + base.settings().maximumRate() + "].");
            }
            var trialProfile = new LoadProfile(
                    LoadProfile.Mode.SINGLE_RUN,
                    LoadProfile.Shape.STEADY,
                    trialRate,
                    List.of(new LoadProfile.Stage(base.settings().durationSeconds(), trialRate)),
                    base.measurementSeconds());
            var trialBounds = new ExecutionBounds(
                    null,
                    base.executionBounds().preAllocatedVUs(),
                    base.executionBounds().maximumVUs(),
                    base.executionBounds().workerCount(),
                    base.executionBounds().generatorCpuMillicores(),
                    base.executionBounds().generatorMemoryMiB(),
                    base.executionBounds().requestTimeoutMs(),
                    base.executionBounds().startupTimeoutSeconds(),
                    base.executionBounds().gracefulStopSeconds(),
                    base.executionBounds().maximumAttemptsPerRun());
            var derived = new Inputs(
                    "experiment-input-v5",
                    base.draftId(),
                    base.draftRevision(),
                    LoadProfile.Mode.SINGLE_RUN.name(),
                    base.target(),
                    base.scenario(),
                    base.settings(),
                    base.loadUnit(),
                    trialProfile.executor(),
                    trialProfile.measurementSeconds(),
                    base.sloOperator(),
                    trialBounds,
                    trialBounds.maximumAttemptSeconds(base.settings()),
                    trialBounds.reservedAttemptsPerLoad(base.settings()),
                    trialProfile,
                    trialRate,
                    base.sloPolicy());
            String encoded = encode(derived);
            String sha = Sha256.hex(encoded);
            UUID trialId = UUID.randomUUID();
            String baseName = parent.displayName() != null && !parent.displayName().isBlank()
                    ? parent.displayName() : base.target().name();
            String rawDisplay = baseName + " · " + label;
            String displayName = rawDisplay.length() > 120 ? rawDisplay.substring(0, 120) : rawDisplay;
            db.update("""
                    INSERT INTO experiment_input_snapshot
                        (id, draft_id, draft_revision, sha256, inputs_json, display_name, created_by, derived_from_snapshot_id)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """, trialId, base.draftId(), base.draftRevision(), sha, encoded, displayName, actor, parentSnapshotId);
            return get(trialId);
        }
    }
}
