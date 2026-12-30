package dev.loadpilot.integrations.k6;

import dev.loadpilot.experiments.*;
import dev.loadpilot.scenarios.*;
import dev.loadpilot.shared.Sha256;
import java.util.List;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.*;

/** Exact approved source is checked, never rewritten. Static checks do not certify runtime isolation. */
@Service
public class ExecutionSourcePolicy {
    public static final String VERSION="literal-http-v2";

    public static final class Violation extends ExperimentDrafts.Problem {
        private final List<ScriptParser.Finding> findings;
        public Violation(String message, List<ScriptParser.Finding> findings) {
            super(422, message);
            this.findings = findings == null ? List.of() : List.copyOf(findings);
        }
        public List<ScriptParser.Finding> findings() { return findings; }
        public String primaryCode() { return findings.isEmpty() ? "SCRIPT_POLICY" : findings.getFirst().code(); }
    }

    private final ScriptParser parser;
    public ExecutionSourcePolicy(ScriptParser parser) {this.parser=parser;}
    @Transactional(propagation=Propagation.NOT_SUPPORTED)
    public void verify(ExperimentSnapshots.Inputs input) {
        var script=input.scenario().script();
        if(!script.approved() || !Sha256.hex(script.source()).equals(script.sha256())) throw new ExperimentDrafts.Problem(409,"Exact approved script integrity failed before execution.");
        ScriptParser.Result result;
        try {result=parser.parseExecution(script.source(),input.target().baseUrl(),input.executionBounds().requestTimeoutMs());}
        catch(ScenarioStore.Problem unavailable) {throw new ExperimentDrafts.Problem(unavailable.status(),"Execution source validation is unavailable. No worker was authorized.");}
        if(!result.syntaxValid() || !result.policyAccepted()) {
            var findings = result.findings() == null ? List.<ScriptParser.Finding>of() : result.findings();
            String message;
            if (!findings.isEmpty()) {
                var first = findings.getFirst();
                message = "Script does not meet execution requirements (" + first.code() + " at line " + first.line() + "): " + first.message();
            } else {
                message = "Script does not meet execution requirements: use direct HTTP calls on the reviewed service address, literal bounded timeouts and redirects: 0. Dynamic capabilities are unsupported.";
            }
            throw new Violation(message, findings);
        }
    }
}
