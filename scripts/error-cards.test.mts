import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { newErrorCards } from './error-cards.mts';

const path = 'client/src/Panel.tsx';
const row = '<div role="alert">{message}<button>{t("com_ui_retry")}</button></div>';
test('a moved recovery row stays allowed but a copy is reported at its new line', () => {
  assert.deepEqual(newErrorCards(path, row, '\n' + row + ';\n' + row), [3]);
});

test('direct error boxes and actionable alerts are shared, including aliased imports', () => {
  const source = `import {Alert as Notice, Button as Action} from '@librechat/client';
 <Notice variant="error"><><Action onClick={retry}>Again</Action></></Notice>;
 <section className="rounded-xl bg-alert-error-fill">{message}</section>;`;
  assert.deepEqual(newErrorCards(path, '', source), [2, 3]);
});

test('leave field errors, menus, plain alerts, shared cards and transcript notices alone', () => {
  const source = `<span role="alert">{error}</span>;
 <MenuItem>{t('com_ui_retry')}</MenuItem>;
 <Alert variant="error">{message}</Alert>;
 <ErrorCard action={{label: t('com_ui_retry')}} />;
 <Alert variant="error-quiet"><Button>Details</Button></Alert>;`;
  assert.deepEqual(newErrorCards(path, '', source), []);
});
