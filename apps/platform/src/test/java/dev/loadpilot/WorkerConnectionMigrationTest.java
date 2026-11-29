package dev.loadpilot;

import dev.loadpilot.integrations.SecretCipher;
import java.sql.DriverManager;
import java.util.UUID;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;

class WorkerConnectionMigrationTest {
    @Test void migratesExistingWorkerBindingAndKeepsInspectionEditsIndependent() throws Exception {
        String url = System.getenv("TEST_DATABASE_URL");
        String user = System.getenv("TEST_DATABASE_USER");
        String password = System.getenv("TEST_DATABASE_PASSWORD");
        String schema = "worker_migration_" + UUID.randomUUID().toString().replace("-", "");
        Flyway.configure().dataSource(url,user,password).schemas(schema).target("29").load().migrate();
        var id = UUID.randomUUID();
        var cipher = new SecretCipher("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
        try (var connection = DriverManager.getConnection(url,user,password)) {
            connection.setSchema(schema);
            try (var target = connection.prepareStatement("""
                    INSERT INTO registered_target(id,name,base_url,environment,namespace,deployment,container)
                    VALUES (?,'Existing fixture','https://fixture.invalid','STAGING','fixture','app','app')
                    """)) {
                target.setObject(1,id);
                target.executeUpdate();
            }
            try (var source = connection.prepareStatement("""
                    INSERT INTO system_connection(target_id,revision,kubernetes_url,kubernetes_ca,kubernetes_token,
                        prometheus_url,prometheus_ca,prometheus_token)
                    VALUES (?,9,'https://worker.fixture.invalid','fixture-ca',?,'','','')
                    """)) {
                source.setObject(1,id);
                source.setString(2,cipher.seal("legacy-token",id+":kube"));
                source.executeUpdate();
            }
            Flyway.configure().dataSource(url,user,password).schemas(schema).load().migrate();
            try (var statement = connection.createStatement()) {
                statement.executeUpdate("UPDATE system_connection SET revision=10,kubernetes_url='https://inspection.fixture.invalid'");
                try (var worker = statement.executeQuery("SELECT * FROM worker_connection")) {
                    assertThat(worker.next()).isTrue();
                    assertThat(worker.getObject("target_id",UUID.class)).isEqualTo(id);
                    assertThat(worker.getLong("revision")).isEqualTo(9);
                    assertThat(worker.getString("kubernetes_url")).isEqualTo("https://worker.fixture.invalid");
                    assertThat(worker.getString("kubernetes_ca")).isEqualTo("fixture-ca");
                    assertThat(worker.getBoolean("legacy")).isTrue();
                    assertThat(cipher.open(worker.getString("kubernetes_token"), id+":kube")).isEqualTo("legacy-token");
                }
            }
        }
    }
}
