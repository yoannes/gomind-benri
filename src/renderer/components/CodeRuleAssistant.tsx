import { ArrowUp, FileText, Loader2, Sparkles, Square, X } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { type RuleLibrary, ruleProposals } from '../../shared/code-rules';
import { type TaskChatTurn, taskMessageLimit } from '../../shared/task-chat';
import { type ProjectConfig, providerLabel } from '../../shared/types';
import { RuleMarkdown } from './CodeRuleEditor';
import { ProviderIcon } from './ProviderIcon';
import type { RulesState } from './use-code-rules';

interface Props {
  rules: RulesState;
  library: RuleLibrary;
  project: ProjectConfig;
  manage: () => void;
}

function Turn({ turn, rules }: { turn: TaskChatTurn; rules: RulesState }) {
  const { summary, proposals } = ruleProposals(turn.reply);
  return (
    <div className="rules-turn">
      <div className="rule-question">{turn.question}</div>
      <div className="rule-author">
        <ProviderIcon provider={turn.provider} />
        {providerLabel(turn.provider)}
      </div>
      {summary && <RuleMarkdown text={summary} />}
      {proposals.map((proposal) => (
        <div className="rule-proposal" key={proposal.path}>
          <div className="rules-location">
            <FileText size={14} />
            <code>{proposal.path}</code>
          </div>
          {proposal.error ? (
            <span className="rules-error">{proposal.error}</span>
          ) : (
            <button
              type="button"
              className="btn btn-sm"
              disabled={!!rules.busy}
              onClick={() => rules.edit(proposal, true)}
            >
              Review draft
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

function RuleConversation({ rules, library }: { rules: RulesState; library: RuleLibrary }) {
  const log = useRef<HTMLDivElement>(null);
  const last = library.turns.at(-1);
  useLayoutEffect(() => {
    const list = log.current;
    if (list && (last || rules.busy)) {
      const latest = list.lastElementChild;
      if (latest instanceof HTMLElement) list.scrollTop = latest.offsetTop;
    }
  }, [last, rules.busy]);
  return (
    <div ref={log} className="rules-conversation" role="log" aria-label="Rule discussion">
      {!last && !rules.busy && (
        <div className="rules-empty">
          <Sparkles size={26} />
          <h2>Which conventions matter here?</h2>
          <p>
            Discuss a specific practice or start with the project’s stack. You can review and edit
            each draft before it reaches the repository.
          </p>
        </div>
      )}
      {library.turns.map((turn) => (
        <Turn key={turn.id} rules={rules} turn={turn} />
      ))}
      {rules.busy === 'ask' && (
        <div className="rules-turn">
          <div className="rule-question">{rules.question}</div>
          <div className="rules-loading" role="status">
            <Loader2 size={14} className="spin" />
            Checking the project and documentation…
          </div>
        </div>
      )}
    </div>
  );
}

const starter =
  'Inspect this repository, explain the stack and versions you find, and propose the most useful missing rules using official documentation.';

export function CodeRuleAssistant({ rules, library, project, manage }: Props) {
  const choices = (['claude', 'codex'] as const).filter((kind) => !!project[`${kind}AccountId`]);
  const [chosen, setChosen] = useState(choices[0]);
  const provider = choices.find((item) => item === chosen) ?? choices[0];
  const previous = library.turns.at(-1)?.provider;
  const send = () => void rules.ask(provider);
  return (
    <div className="rules-document">
      <div className="rule-heading">
        <span className="rules-location">
          <Sparkles size={16} />
          Rule assistant
        </span>
        {!!library.turns.length && (
          <button
            className="btn btn-sm"
            type="button"
            disabled={!!rules.busy}
            onClick={() => void rules.clearChat()}
          >
            Clear chat
          </button>
        )}
        <button
          type="button"
          className="btn btn-sm btn-icon"
          onClick={rules.cancel}
          disabled={!!rules.busy}
          aria-label="Close assistant"
        >
          <X size={14} />
        </button>
      </div>
      {!provider ? (
        <div className="rules-empty">
          <h2>Choose a provider account</h2>
          <p>
            Select and save a Claude or Codex account to ask about this project’s stack and draft
            rules with official sources.
          </p>
          <button type="button" className="btn" onClick={manage}>
            Open AI providers
          </button>
        </div>
      ) : (
        <>
          <p className="field-hint">
            The agent can read this checkout and search public documentation.{' '}
            {rules.selected && (
              <>
                Selected file <code>{rules.selected.path}</code>.
              </>
            )}
          </p>
          {library.historyWarning && <span className="field-hint">{library.historyWarning}</span>}
          <RuleConversation rules={rules} library={library} />
          {rules.error && (
            <span role="alert" className="rules-error">
              {rules.error}
            </span>
          )}
          {!rules.busy && !rules.question && (
            <div className="rule-starters">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void rules.ask(provider, starter)}
              >
                Suggest rules for this stack
              </button>
              {rules.selected && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() =>
                    void rules.ask(
                      provider,
                      'Check the selected rule against official guidance for the versions used here and suggest any corrections.'
                    )
                  }
                >
                  Check selected rule
                </button>
              )}
            </div>
          )}
          {previous && previous !== provider && (
            <span className="field-hint">
              {providerLabel(provider)} will see up to six previous exchanges.
            </span>
          )}
          <div className="rule-composer">
            <textarea
              placeholder="Ask about your stack or describe a rule…"
              aria-label="Message the rule assistant"
              value={rules.question}
              readOnly={!!rules.busy}
              maxLength={taskMessageLimit}
              rows={2}
              onChange={(event) => rules.setQuestion(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  send();
                }
              }}
            />
            <div className="rule-footer">
              <div className="rule-author">
                <ProviderIcon provider={provider} />
                <select
                  value={provider}
                  aria-label="Rule assistant provider"
                  disabled={!!rules.busy}
                  onChange={(event) =>
                    setChosen(event.target.value === 'codex' ? 'codex' : 'claude')
                  }
                >
                  {choices.map((kind) => (
                    <option key={kind} value={kind}>
                      {providerLabel(kind)}
                    </option>
                  ))}
                </select>
              </div>
              {rules.busy === 'ask' ? (
                <button className="btn btn-sm" type="button" onClick={rules.stop}>
                  <Square size={12} />
                  Stop
                </button>
              ) : (
                <button
                  className="btn btn-primary btn-icon"
                  type="button"
                  disabled={!!rules.busy || !rules.question.trim()}
                  aria-label="Send message"
                  onClick={send}
                >
                  <ArrowUp size={16} />
                </button>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
