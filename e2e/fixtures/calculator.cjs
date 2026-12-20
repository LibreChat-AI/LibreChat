const restartRejected = '73031 inch';

function calculatorInput(prompt) {
  const match = /^E2E_CALCULATOR_RESULT:(allow|withhold):[a-f0-9-]+(?::(restart|restart-control))?$/.exec(
    prompt,
  );
  if (!match) return;
  if (match[1] === 'allow') return '62000 + 27';
  return match[2] === 'restart-control' ? '73000 inch + 31 inch' : '73000 + 31';
}

module.exports = { calculatorInput, restartRejected };
