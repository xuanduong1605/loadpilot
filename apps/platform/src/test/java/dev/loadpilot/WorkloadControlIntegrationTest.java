package dev.loadpilot;

import dev.loadpilot.experiments.ExperimentDrafts;
import dev.loadpilot.targets.*;
import dev.loadpilot.workloads.*;
import dev.loadpilot.workloads.WorkloadModels.*;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.test.context.support.WithMockUser;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.transaction.annotation.Transactional;
import static org.assertj.core.api.Assertions.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

@SpringBootTest(properties = {
        "platform.username=admin", "platform.password=integration-test-password-123",
        "spring.datasource.url=${TEST_DATABASE_URL:jdbc:postgresql://127.0.0.1:5432/loadpilot_test}",
        "spring.datasource.username=${TEST_DATABASE_USER:loadpilot_test}",
        "spring.datasource.password=${TEST_DATABASE_PASSWORD}"
})
@AutoConfigureMockMvc
@WithMockUser(username = "admin", roles = "OPERATOR")
@Transactional
class WorkloadControlIntegrationTest {
    @Autowired MockMvc mvc;
    @Autowired JdbcTemplate db;
    @Autowired TargetStore targets;
    @Autowired WorkloadControlService workloads;

    static final class FakeWorkloadPort implements WorkloadPort {
        String uid = "dep-uid-1";
        String rv = "100";
        long generation = 1;
        long observedGeneration = 1;
        ControlledFields fields = new ControlledFields(2, 500, 500);
        String memoryRequest = "256Mi";
        String memoryLimit = "256Mi";
        int readyReplicas = 2;
        boolean hpaManaged = false;
        List<String> gitOps = List.of();
        Map<String, String> unrelated = new LinkedHashMap<>(Map.of("team", "payments", "release", "v1"));
        boolean failInspect = false;
        boolean simulateRolloutFailure = false;

        @Override
        public WorkloadState inspect(WorkloadScope scope) {
            if (failInspect) throw new IllegalStateException("Cluster API unreachable");
            return new WorkloadState(uid, rv, generation, observedGeneration, fields,
                    memoryRequest, memoryLimit, fields.replicas(), readyReplicas, readyReplicas,
                    hpaManaged, gitOps, Map.copyOf(unrelated));
        }

        @Override
        public PatchReceipt patchControlledFields(WorkloadScope scope, String expectedUid, ControlledFields desired) {
            if (!Objects.equals(uid, expectedUid)) throw new IllegalStateException("UID mismatch");
            this.fields = desired;
            this.generation++;
            this.rv = String.valueOf(Integer.parseInt(rv) + 1);
            if (!simulateRolloutFailure) {
                this.observedGeneration = this.generation;
                this.readyReplicas = desired.replicas();
            } else {
                this.observedGeneration = this.generation;
                this.readyReplicas = 0; // Rollout stuck
            }
            return new PatchReceipt(uid, rv, generation);
        }
    }

    @Test
    void patchAndRestorePreserveUnrelatedEditsAndReleaseLeaseOnlyAfterReadiness() throws Exception {
        var target = createTarget();
        var port = new FakeWorkloadPort();

        var session = workloads.acquireAndSnapshot(target.id(), "controller-a", 300, port, "admin");
        assertThat(session.fencingGeneration()).isEqualTo(1L);
        assertThat(session.originalFields()).isEqualTo(new ControlledFields(2, 500, 500));
        assertThat(session.restorationState()).isEqualTo(RestorationState.NOT_REQUIRED);

        // Competing owner rejected while active
        assertThatThrownBy(() -> workloads.acquireAndSnapshot(target.id(), "controller-b", 300, port, "admin"))
                .isInstanceOf(ExperimentDrafts.Problem.class)
                .hasMessageContaining("owned by another");

        // Stale fencing generation rejected
        assertThatThrownBy(() -> workloads.applyCandidate(session.id(), 999L, ControlledFields.coupled(3, 750), port, "admin"))
                .isInstanceOf(ExperimentDrafts.Problem.class)
                .hasMessageContaining("fencing");

        // Simulate unrelated external edit (annotation) while candidate is applied
        var applied = workloads.applyCandidate(session.id(), 1L, ControlledFields.coupled(3, 750), port, "admin");
        assertThat(applied.mutationState()).isEqualTo(MutationState.APPLIED);
        assertThat(applied.restorationState()).isEqualTo(RestorationState.PENDING);
        port.unrelated.put("external-note", "keep-me");

        // Restore original controlled fields -> preserves memory and unrelated annotation, verifies readiness, releases lease
        var restored = workloads.restore(session.id(), 1L, port, "admin");
        assertThat(restored.restorationState()).isEqualTo(RestorationState.RESTORED);
        assertThat(port.fields).isEqualTo(new ControlledFields(2, 500, 500));
        assertThat(port.memoryRequest).isEqualTo("256Mi");
        assertThat(port.unrelated).containsEntry("external-note", "keep-me");
        assertThat(workloads.getLease(target.id()).status()).isEqualTo(LeaseStatus.RELEASED);

        mvc.perform(get("/api/workloads/sessions/" + session.id()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.restorationState").value("RESTORED"))
                .andExpect(jsonPath("$.operations.length()").value(2));
    }

    @Test
    void rejectsHpaAndGitOpsConflictsBeforeMutation() {
        var target = createTarget();
        var port = new FakeWorkloadPort();
        port.hpaManaged = true;
        assertThatThrownBy(() -> workloads.acquireAndSnapshot(target.id(), "controller-a", 300, port, "admin"))
                .isInstanceOf(ExperimentDrafts.Problem.class)
                .hasMessageContaining("HorizontalPodAutoscaler");

        port.hpaManaged = false;
        port.gitOps = List.of("argocd.argoproj.io/tracking-id");
        assertThatThrownBy(() -> workloads.acquireAndSnapshot(target.id(), "controller-a", 300, port, "admin"))
                .isInstanceOf(ExperimentDrafts.Problem.class)
                .hasMessageContaining("GitOps");
    }

    @Test
    void driftOfflineAndRolloutFailureRetainRecoveryProtectionEvenAfterLeaseExpiry() {
        var target = createTarget();
        var port = new FakeWorkloadPort();
        var session = workloads.acquireAndSnapshot(target.id(), "controller-a", 60, port, "admin");
        workloads.applyCandidate(session.id(), 1L, ControlledFields.coupled(3, 750), port, "admin");

        // 1. Offline API during restore -> stays PENDING and RECOVERY_LOCKED
        port.failInspect = true;
        var offline = workloads.restore(session.id(), 1L, port, "admin");
        assertThat(offline.restorationState()).isEqualTo(RestorationState.PENDING);
        assertThat(workloads.getLease(target.id()).status()).isEqualTo(LeaseStatus.RECOVERY_LOCKED);

        // Even if lease expires in DB, competing owner CANNOT acquire while unresolved restoration exists!
        db.update("UPDATE workload_lease SET expires_at = CURRENT_TIMESTAMP - INTERVAL '1 hour' WHERE target_id = ?", target.id());
        port.failInspect = false;
        assertThatThrownBy(() -> workloads.acquireAndSnapshot(target.id(), "controller-b", 300, port, "admin"))
                .isInstanceOf(ExperimentDrafts.Problem.class)
                .hasMessageContaining("unresolved restoration");

        // 2. External controlled-field drift -> DRIFT_DETECTED, refuses to overwrite external edit!
        port.fields = new ControlledFields(5, 1000, 1000);
        var drifted = workloads.restore(session.id(), 1L, port, "admin");
        assertThat(drifted.restorationState()).isEqualTo(RestorationState.DRIFT_DETECTED);
        assertThat(port.fields).isEqualTo(new ControlledFields(5, 1000, 1000)); // External edit NOT overwritten!
        assertThat(workloads.getLease(target.id()).status()).isEqualTo(LeaseStatus.RECOVERY_LOCKED);
    }

    @Test
    void rolloutFailureDoesNotClaimAppliedAndUidMismatchBlocksRestore() {
        var target = createTarget();
        var port = new FakeWorkloadPort();
        port.simulateRolloutFailure = true;

        var session = workloads.acquireAndSnapshot(target.id(), "controller-a", 300, port, "admin");
        var failedRollout = workloads.applyCandidate(session.id(), 1L, ControlledFields.coupled(4, 1000), port, "admin");
        assertThat(failedRollout.mutationState()).isEqualTo(MutationState.ROLLOUT_FAILED);
        assertThat(failedRollout.restorationState()).isEqualTo(RestorationState.PENDING);

        // UID mismatch prevents blind restore
        port.simulateRolloutFailure = false;
        port.uid = "dep-uid-recreated";
        var uidMismatch = workloads.restore(session.id(), 1L, port, "admin");
        assertThat(uidMismatch.restorationState()).isEqualTo(RestorationState.FAILED);
        assertThat(uidMismatch.conflictReason()).contains("UID changed");
        assertThat(workloads.getLease(target.id()).status()).isEqualTo(LeaseStatus.RECOVERY_LOCKED);
    }

    private Target createTarget() {
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        return targets.create(new TargetInput(
                "WkSvc " + suffix, "http://wk-" + suffix + ".local:8080", "STAGING",
                "ns-" + suffix, "wk-" + suffix, "app", "cred-ref", "prom-ref", null), "admin");
    }
}
