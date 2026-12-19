package dev.loadpilot;

import dev.loadpilot.access.AccessResponses;
import dev.loadpilot.access.AccessAudit;
import dev.loadpilot.access.LoginThrottle;
import dev.loadpilot.access.IdleSessionFilter;
import dev.loadpilot.access.AccountStatusFilter;
import dev.loadpilot.access.DatabaseAccounts;
import dev.loadpilot.access.WorkerVerifierAuthFilter;
import dev.loadpilot.integrations.k6.RuntimeVerifierStore;
import dev.loadpilot.shared.HttpRequestLog;
import javax.sql.DataSource;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.annotation.Order;
import org.springframework.http.HttpMethod;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.provisioning.JdbcUserDetailsManager;
import org.springframework.security.authentication.AuthenticationServiceException;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.authentication.UsernamePasswordAuthenticationFilter;
import org.springframework.security.web.context.SecurityContextHolderFilter;
import org.springframework.security.web.csrf.CsrfException;
import org.springframework.security.web.session.HttpSessionEventPublisher;

@Configuration
class SecurityConfig {
    @Bean PasswordEncoder passwordEncoder() { return new BCryptPasswordEncoder(); }

    @Bean
    JdbcUserDetailsManager users(DataSource source) {
        return new DatabaseAccounts(source);
    }

    @Bean HttpSessionEventPublisher sessionEvents() { return new HttpSessionEventPublisher(); }

    @Bean
    @Order(1)
    SecurityFilterChain workerVerificationSecurity(
            HttpSecurity http,
            AccessResponses responses,
            ObjectProvider<RuntimeVerifierStore> verifiersProvider) throws Exception {
        return http.securityMatcher("/api/workers/runtime-verification/v1/**")
                .requestCache(cache -> cache.disable())
                .csrf(csrf -> csrf.disable())
                .sessionManagement(s -> s.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .addFilterBefore(new WorkerVerifierAuthFilter(verifiersProvider.getIfAvailable(), responses),
                        UsernamePasswordAuthenticationFilter.class)
                .authorizeHttpRequests(a -> a.anyRequest().hasRole("VERIFIER_WORKER"))
                .exceptionHandling(errors -> errors
                        .authenticationEntryPoint((req, res, ex) -> responses.error(res, 401, "UNAUTHENTICATED", "Worker authentication required."))
                        .accessDeniedHandler((req, res, ex) -> responses.error(res, 403, "FORBIDDEN", "Worker request not permitted.")))
                .build();
    }

    @Bean
    @Order(2)
    SecurityFilterChain security(HttpSecurity http, AccessResponses responses, AccessAudit audit, JdbcUserDetailsManager users) throws Exception {
        return http.requestCache(cache -> cache.disable())
                .addFilterAfter(new IdleSessionFilter(responses), SecurityContextHolderFilter.class)
                .addFilterAfter(new AccountStatusFilter(users, responses), IdleSessionFilter.class)
                .authorizeHttpRequests(a -> a.requestMatchers(HttpMethod.GET, "/actuator/health", "/api/access/csrf").permitAll()
                        .requestMatchers(HttpMethod.POST, "/api/access/login").permitAll()
                        .anyRequest().hasRole("OPERATOR"))
                .exceptionHandling(errors -> errors
                        .authenticationEntryPoint((req, res, ex) -> responses.error(res, 401, "UNAUTHENTICATED", "Sign in to continue."))
                        .accessDeniedHandler((req, res, ex) -> responses.error(res, 403,
                                ex instanceof CsrfException ? "CSRF_INVALID" : "FORBIDDEN", "Request not permitted.")))
                .sessionManagement(s -> s.sessionFixation(f -> f.changeSessionId())
                        .maximumSessions(1).expiredSessionStrategy(event -> responses.error(event.getResponse(),
                                401, "UNAUTHENTICATED", "Sign in to continue.")))
                .addFilterBefore(new LoginThrottle(responses, audit), UsernamePasswordAuthenticationFilter.class)
                .formLogin(form -> form.loginPage("/login/").loginProcessingUrl("/api/access/login")
                        .successHandler((req, res, auth) -> {
                            req.getSession().setAttribute(IdleSessionFilter.LAST_INTERACTIVE, System.currentTimeMillis());
                            if (audit.record(res, auth.getName(), "LOGIN", "SUCCESS"))
                                responses.identity(res, auth, req.getSession().getMaxInactiveInterval());
                            else {
                                req.getSession().invalidate();
                                SecurityContextHolder.clearContext();
                            }
                        })
                        .failureHandler((req, res, ex) -> {
                            if (ex instanceof AuthenticationServiceException) {
                                HttpRequestLog.recordFailure(ex);
                                responses.error(res, 503, "ACCESS_UNAVAILABLE", "Sign-in service is unavailable. Try again later.");
                            } else if (audit.record(res, null, "LOGIN", "DENIED"))
                                responses.error(res, 401, "INVALID_CREDENTIALS", "Username or password is incorrect.");
                        }))
                .logout(logout -> logout.logoutUrl("/api/access/logout").deleteCookies("LOADPILOT_SESSION")
                        .logoutSuccessHandler((req, res, auth) -> {
                            if (audit.record(res, auth == null ? null : auth.getName(), "LOGOUT", "SUCCESS")) res.setStatus(204);
                        }))
                .build();
    }
}
