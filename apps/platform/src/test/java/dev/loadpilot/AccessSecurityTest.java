package dev.loadpilot;

import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.access.AccessApi;
import dev.loadpilot.access.AccessAudit;
import dev.loadpilot.access.AccessResponses;
import dev.loadpilot.shared.HttpRequestLog;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.dao.DataAccessResourceFailureException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.security.authentication.AuthenticationServiceException;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.core.userdetails.UsernameNotFoundException;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.security.provisioning.JdbcUserDetailsManager;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import static org.assertj.core.api.Assertions.assertThat;
import static org.hamcrest.Matchers.containsString;
import static org.hamcrest.Matchers.not;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

@WebMvcTest(controllers = {AccessApi.class, FoundationApi.class}, properties = {
        "platform.username=admin", "platform.password=integration-test-password-123"})
@Import({SecurityConfig.class, AccessResponses.class, AccessAudit.class})
class AccessSecurityTest {
    @Autowired MockMvc mvc;
    @MockitoBean JdbcTemplate database;
    @MockitoBean JdbcUserDetailsManager users;

    @BeforeEach void configuredAccount() {
        String password = new BCryptPasswordEncoder().encode("integration-test-password-123");
        when(users.loadUserByUsername(anyString())).thenAnswer(call -> {
            if (!"admin".equals(call.getArgument(0))) throw new UsernameNotFoundException("Unknown account");
            return User.withUsername("admin").password(password).roles("OPERATOR").build();
        });
    }

    @Test void anonymousBasicAndMissingCsrfCannotBypassSessionSecurity() throws Exception {
        mvc.perform(get("/api/status")).andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.code").value("UNAUTHENTICATED"))
                .andExpect(header().doesNotExist("WWW-Authenticate"));
        mvc.perform(get("/api/status").with(httpBasic("admin", "integration-test-password-123")))
                .andExpect(status().isUnauthorized());
        mvc.perform(post("/api/access/login").param("username", "admin").param("password", "integration-test-password-123"))
                .andExpect(status().isForbidden()).andExpect(jsonPath("$.code").value("CSRF_INVALID"));
        mvc.perform(get("/api/status").with(user("viewer").roles("VIEWER")))
                .andExpect(status().isForbidden()).andExpect(jsonPath("$.code").value("FORBIDDEN"));
    }

    @Test void wrongLoginIsGenericAndAuditsNoSubmittedUsername() throws Exception {
        var log=(Logger)LoggerFactory.getLogger(HttpRequestLog.class);
        var events=new ListAppender<ILoggingEvent>();
        events.start();
        log.addAppender(events);
        try {
            String id=mvc.perform(post("/api/access/login").with(csrf())
                            .param("username", "untrusted-input").param("password", "untrusted-password"))
                    .andExpect(status().isUnauthorized()).andExpect(jsonPath("$.code").value("INVALID_CREDENTIALS"))
                    .andReturn().getResponse().getHeader(HttpRequestLog.HEADER);
            assertThat(id).matches("[0-9a-f-]{36}");
            assertThat(events.list).singleElement().satisfies(event -> assertThat(event.getFormattedMessage())
                    .contains("request_id="+id,"route=/api/access/login","status=401","code=INVALID_CREDENTIALS")
                    .doesNotContain("untrusted-input","untrusted-password"));
        } finally {
            log.detachAppender(events);
            events.stop();
        }
        verify(database).update(anyString(), isNull(), eq("LOGIN"), eq("SESSION"), isNull(), eq("DENIED"));
    }

    @Test void realCsrfLoginRotatesSessionAndLogoutRevokesAccess() throws Exception {
        var bootstrap = mvc.perform(get("/api/access/csrf")).andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store")).andReturn();
        var json = new ObjectMapper();
        var token = json.readTree(bootstrap.getResponse().getContentAsString()).get("token").asText();
        var session = (MockHttpSession) bootstrap.getRequest().getSession(false);
        String oldId = session.getId();
        mvc.perform(post("/api/access/login").session(session).header("X-CSRF-TOKEN", token)
                        .param("username", "admin").param("password", "integration-test-password-123"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.username").value("admin"));
        assertThat(session.getId()).isNotEqualTo(oldId);
        mvc.perform(get("/api/access/session").session(session)).andExpect(status().isOk());
        mvc.perform(get("/api/status").session(session)).andExpect(status().isOk());
        mvc.perform(post("/api/access/logout").session(session).header("X-CSRF-TOKEN", token))
                .andExpect(status().isForbidden());
        mvc.perform(post("/api/access/logout").session(session).with(csrf())).andExpect(status().isNoContent())
                .andExpect(cookie().maxAge("LOADPILOT_SESSION", 0));
        assertThat(session.isInvalid()).isTrue();
        mvc.perform(get("/api/access/session")).andExpect(status().isUnauthorized());
        verify(database).update(anyString(), eq("admin"), eq("LOGIN"), eq("SESSION"), isNull(), eq("SUCCESS"));
        verify(database).update(anyString(), eq("admin"), eq("LOGOUT"), eq("SESSION"), isNull(), eq("SUCCESS"));
    }

    @Test void databaseAuditFailureCannotEstablishAccess() throws Exception {
        when(database.update(anyString(), any(), any(), any(), any(), any())).thenThrow(new DataAccessResourceFailureException("private-detail"));
        var session = new MockHttpSession();
        mvc.perform(post("/api/access/login").session(session).with(csrf())
                        .param("username", "admin").param("password", "integration-test-password-123"))
                .andExpect(status().isServiceUnavailable()).andExpect(jsonPath("$.code").value("ACCESS_UNAVAILABLE"))
                .andExpect(content().string(not(containsString("private-detail"))));
        assertThat(session.isInvalid()).isTrue();
    }

    @Test void signingInAgainExpiresThePreviousOperatorSession() throws Exception {
        var first = mvc.perform(post("/api/access/login").with(csrf())
                        .param("username", "admin").param("password", "integration-test-password-123"))
                .andExpect(status().isOk()).andReturn();
        var previous = (MockHttpSession) first.getRequest().getSession(false);
        mvc.perform(post("/api/access/login").with(csrf())
                        .param("username", "admin").param("password", "integration-test-password-123"))
                .andExpect(status().isOk());
        mvc.perform(get("/api/access/session").session(previous)).andExpect(status().isUnauthorized());
    }

    @Test void accountDatabaseOutageFailsClosedWithoutLeakingDetails() throws Exception {
        when(users.loadUserByUsername("admin")).thenThrow(new AuthenticationServiceException("Account storage is unavailable."));
        mvc.perform(post("/api/access/login").with(csrf()).param("username", "admin").param("password", "integration-test-password-123"))
                .andExpect(status().isServiceUnavailable()).andExpect(jsonPath("$.code").value("ACCESS_UNAVAILABLE"))
                .andExpect(content().string(not(containsString("private-database-detail"))));
        mvc.perform(get("/api/status").with(user("admin").roles("OPERATOR")))
                .andExpect(status().isServiceUnavailable()).andExpect(jsonPath("$.code").value("ACCESS_UNAVAILABLE"));
    }

    @Test void accountLookupOutageDoesNotPreventLogoutRevokingTheSession() throws Exception {
        when(users.loadUserByUsername("admin")).thenThrow(new AuthenticationServiceException("Account storage is unavailable."));
        var session = new MockHttpSession();
        mvc.perform(post("/api/access/logout").session(session).with(user("admin").roles("OPERATOR")).with(csrf()))
                .andExpect(status().isNoContent()).andExpect(cookie().maxAge("LOADPILOT_SESSION", 0));
        assertThat(session.isInvalid()).isTrue();
    }
}
