/** Render only text nodes; caller-controlled contents must never become markup. */
export function mountWorkbench(App, doc = document) {
  const target = doc.getElementById('result');
  const status = doc.getElementById('status');
  const exportPanel = doc.getElementById('export');
  const reviewed = doc.getElementById('reviewed');
  const prepare = doc.getElementById('prepare');
  const portable = doc.getElementById('portable');
  let current = null;

  function element(tag, value, parent = target, className) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (value !== undefined) node.textContent = String(value);
    parent.append(node);
    return node;
  }
  function panel(title) {
    const node = element('div', undefined, target, 'panel');
    element('h2', title, node);
    return node;
  }
  function details(record, parent) {
    const dl = element('dl', undefined, parent);
    for (const [key, value] of Object.entries(record)) {
      element('dt', key, dl);
      element('dd', value === null ? 'Unknown' : String(value), dl);
    }
  }
  function reset() {
    current = null;
    target.replaceChildren();
    reviewed.checked = false;
    prepare.disabled = true;
    portable.value = '';
    portable.hidden = true;
    exportPanel.hidden = true;
  }
  function render(result) {
    reset();
    if (!result || typeof result.kind !== 'string') {
      status.textContent = 'No supported workbench result was received.';
      return;
    }
    try {
      if (result.kind === 'preference') {
        status.textContent = 'Preference candidate — not approved or trained';
        details({ domain: result.record.domain, prompt: result.record.prompt }, panel('Input'));
        element('p', result.record.chosen, panel('Preferred answer'), 'pre');
        element('p', result.record.rejected, panel('Rejected answer'), 'pre');
        element('p', `Best-effort redactions: ${result.redactions}. Inspect all fields manually.`);
      } else if (result.kind === 'work_order') {
        status.textContent = 'Work order — self-reported progress';
        const record = result.record;
        const summary = panel(record.title);
        details(
          { state: record.state, revision: record.revision, objective: record.objective },
          summary,
        );
        const criteria = panel(
          `Acceptance criteria: ${result.reportedCriteria}/${result.totalCriteria} reported`,
        );
        const list = element('ul', undefined, criteria);
        for (const item of record.criteria) {
          const proof = record.evidence.find((e) => e.criterionId === item.id);
          const li = element('li', item.description, list);
          element('p', proof ? `Reported: ${proof.description}` : 'Not yet reported', li, 'muted');
        }
      } else if (result.kind === 'prose_lint') {
        status.textContent = 'Style findings — not authorship detection';
        const excerpt = element(
          'p',
          undefined,
          panel(`${result.findings.length} patterns flagged`),
          'pre',
        );
        let offset = 0;
        for (const hit of result.findings) {
          if (
            !Number.isInteger(hit.start) ||
            !Number.isInteger(hit.end) ||
            hit.start < offset ||
            hit.end <= hit.start ||
            hit.end > result.text.length
          )
            continue;
          excerpt.append(doc.createTextNode(result.text.slice(offset, hit.start)));
          const mark = element('mark', result.text.slice(hit.start, hit.end), excerpt);
          mark.title = hit.rule;
          offset = hit.end;
        }
        excerpt.append(doc.createTextNode(result.text.slice(offset)));
        const findings = element('ul', undefined, panel('Findings'));
        for (const hit of result.findings)
          element('li', `${hit.match}: ${hit.rule} (${hit.language})`, findings);
        if (result.findingLimitReached)
          element('p', 'Finding limit reached; additional patterns may exist.');
      } else if (result.kind === 'evidence_check') {
        status.textContent = 'Quotation evidence — exact matching only';
        for (const item of result.checks) {
          details(
            {
              source: item.title ?? item.sourceId,
              claim: item.claim,
              quotation: item.quote,
              status: item.status,
              matches: item.matches.length,
            },
            panel('Evidence'),
          );
        }
      } else if (result.kind === 'execution_receipt') {
        status.textContent = 'Execution receipt — declared, not verified';
        details(result.record, panel('Declared metadata'));
        element('p', result.digest, panel('Record digest (not a signature)'), 'mono');
      } else {
        status.textContent = 'Unsupported result type.';
        return;
      }
      element('p', result.limitations, target, 'muted');
      current = result;
      exportPanel.hidden = false;
    } catch {
      reset();
      status.textContent = 'The result could not be displayed safely.';
    }
  }

  reviewed.addEventListener('change', () => {
    prepare.disabled = !reviewed.checked || !current;
    portable.hidden = true;
    portable.value = '';
  });
  prepare.addEventListener('click', () => {
    if (!reviewed.checked || !current) return;
    portable.value = JSON.stringify(
      current.kind === 'work_order' ? current.record : current,
      null,
      2,
    );
    portable.hidden = false;
    portable.focus();
    portable.select();
  });

  const app = new App({ name: 'Local Agent Workbench', version: '0.1.0' });
  app.ontoolresult = (result) => render(result.structuredContent);
  app.onteardown = async () => {
    reset();
    return {};
  };
  return app.connect().catch(() => {
    reset();
    status.textContent = 'Unable to connect to the host.';
  });
}
