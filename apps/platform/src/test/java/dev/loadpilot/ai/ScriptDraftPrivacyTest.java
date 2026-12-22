package dev.loadpilot.ai;

import java.util.List;
import org.junit.jupiter.api.Test;
import static org.assertj.core.api.Assertions.assertThat;

class ScriptDraftPrivacyTest {
    @Test void replacesEveryMentionedPathBeforeTheGoalLeavesLoadpilot() {
        assertThat(AssistantScriptDraft.withoutPaths("HEAD /ready, then GET /products/items. Expect 200.", List.of("/ready", "/products/items")))
                .isEqualTo("HEAD path 1, then GET path 2. Expect 200.");
        assertThat(AssistantScriptDraft.withoutPaths("GET:/a/b;/a then url=/a/b", List.of("/a", "/a/b")))
                .isEqualTo("GET:path 2;path 1 then url=path 2");
        assertThat(AssistantScriptDraft.withoutPaths("fetch|/private/x|", List.of("/private/x"))).isEqualTo("fetch|path 1|");
        assertThat(AssistantScriptDraft.withoutPaths("GET / and expect 2xx/3xx", List.of())).isEqualTo("GET the base path and expect 2xx/3xx");
    }

    @Test void keepsPathsThatContainColonsWhole() {
        assertThat(AssistantScriptDraft.extractMentionedPaths("GET /items/a:b: expect 200")).containsExactly("/items/a:b");
    }
}
