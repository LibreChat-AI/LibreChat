import React from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import SkillMarkdownRenderer from '../SkillMarkdownRenderer';

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '/sub',
}));

function LocationProbe() {
  const location = useLocation();

  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
}

function renderMarkdown(content: string, currentFilePath = 'SKILL.md') {
  return render(
    <MemoryRouter initialEntries={['/skills/skill-id']}>
      <SkillMarkdownRenderer
        content={content}
        skillId="skill-id"
        currentFilePath={currentFilePath}
      />
      <LocationProbe />
    </MemoryRouter>,
  );
}

describe('SkillMarkdownRenderer', () => {
  it('routes relative links from SKILL.md to the skill file viewer', () => {
    renderMarkdown('[source selection](references/source-selection.md)');

    const link = screen.getByRole('link', { name: 'source selection' });
    expect(link).toHaveAttribute(
      'href',
      '/skills/skill-id?skill=skill-id&file=references%2Fsource-selection.md',
    );

    fireEvent.click(link);

    expect(screen.getByTestId('location')).toHaveTextContent(
      '/skills/skill-id?skill=skill-id&file=references%2Fsource-selection.md',
    );
  });

  it('normalizes relative links from a nested markdown file', () => {
    renderMarkdown(
      [
        '[sibling](./source.md)',
        '[parent](../overview.md)',
        '[encoded](../source%20selection.md#details)',
      ].join('\n\n'),
      'references/guides/current.md',
    );

    expect(screen.getByRole('link', { name: 'sibling' })).toHaveAttribute(
      'href',
      '/skills/skill-id?skill=skill-id&file=references%2Fguides%2Fsource.md',
    );
    expect(screen.getByRole('link', { name: 'parent' })).toHaveAttribute(
      'href',
      '/skills/skill-id?skill=skill-id&file=references%2Foverview.md',
    );
    expect(screen.getByRole('link', { name: 'encoded' })).toHaveAttribute(
      'href',
      '/skills/skill-id?skill=skill-id&file=references%2Fsource+selection.md#details',
    );
  });

  it.each([
    ['external URL', 'https://example.com/docs'],
    ['mailto link', 'mailto:person@example.com'],
    ['telephone link', 'tel:+1234567890'],
    ['page anchor', '#section'],
    ['absolute app path', '/settings'],
    ['protocol-relative URL', '//cdn.example.com/file.md'],
  ])('leaves %s unchanged', (label, href) => {
    renderMarkdown(`[${label}](${href})`);

    expect(screen.getByRole('link', { name: label })).toHaveAttribute('href', href);
  });

  it('keeps single-tilde ranges unstruck while rendering double-tilde strikethrough', () => {
    const { container } = renderMarkdown('Latency 20~60 ms or 30~50 ms, ~~legacy~~');

    expect(container.querySelector('sub')).toBeNull();
    expect(container.querySelectorAll('del')).toHaveLength(1);
    expect(container.querySelector('del')).toHaveTextContent('legacy');
  });

  it('continues to sanitize unsafe URL protocols', () => {
    renderMarkdown('[unsafe](javascript:alert(1))');

    expect(screen.getByRole('link', { name: 'unsafe' })).toHaveAttribute('href', '');
  });

  it('prefixes LibreChat files and leaves links to other apps at the origin root', () => {
    renderMarkdown(
      '![chart](/images/chart.png) [file](/api/files/download/a) [other](/other-app/)',
    );

    expect(screen.getByRole('img', { name: 'chart' })).toHaveAttribute(
      'src',
      '/sub/images/chart.png',
    );
    expect(screen.getByRole('link', { name: 'file' })).toHaveAttribute(
      'href',
      '/sub/api/files/download/a',
    );
    expect(screen.getByRole('link', { name: 'other' })).toHaveAttribute('href', '/other-app/');
  });

  it('prefixes links to app pages', () => {
    renderMarkdown('[chat](/c/new) [other](/cookbook/)');

    expect(screen.getByRole('link', { name: 'chat' })).toHaveAttribute('href', '/sub/c/new');
    expect(screen.getByRole('link', { name: 'other' })).toHaveAttribute('href', '/cookbook/');
  });

  it('marks passages the author tagged with their language, and draws no other HTML', () => {
    const { container } = renderMarkdown(
      [
        'Say <span lang="fr">bonjour</span> first.',
        '<div lang="pt-BR">',
        'Um **parágrafo**.',
        '</div>',
        '<span lang="fr" onclick="steal()">texte</span>',
      ].join('\n\n'),
    );

    expect(screen.getByText('bonjour')).toHaveAttribute('lang', 'fr');
    expect(screen.getByText('parágrafo').closest('[lang]')).toHaveAttribute('lang', 'pt-BR');
    expect(container.querySelector('[onclick]')).toBeNull();
    expect(container).toHaveTextContent('<span lang="fr" onclick="steal()">texte</span>');
  });

  it('marks passages written on the lines of their tags, nested and with references', () => {
    const { container } = renderMarkdown(
      [
        '<div lang="es">',
        'Hola **mundo** y [la guía][guide].',
        '<p lang="de">Hallo</p>',
        'Hasta luego.',
        '</div>',
        '',
        '[guide]: https://example.com',
      ].join('\n'),
    );

    expect(screen.getByText('mundo').closest('[lang]')).toHaveAttribute('lang', 'es');
    expect(screen.getByText('Hallo')).toHaveAttribute('lang', 'de');
    expect(screen.getByText('Hasta luego.').closest('[lang]')).toHaveAttribute('lang', 'es');
    expect(screen.getByRole('link', { name: 'la guía' })).toHaveAttribute(
      'href',
      'https://example.com',
    );
    expect(container).not.toHaveTextContent('<');
  });

  it('keeps a marked phrase inside its sentence within a passage', () => {
    renderMarkdown(
      ['<div lang="es">', 'Hola <span lang="fr">bonjour</span> amigo.', '</div>'].join('\n'),
    );

    const phrase = screen.getByText('bonjour');
    expect(phrase).toHaveAttribute('lang', 'fr');
    expect(phrase.closest('p')).toHaveTextContent('Hola bonjour amigo.');
  });

  it('leaves the code inside a passage as it was written', () => {
    const example = ['<div>', '', '<p lang="fr">Salut</p>', '</div>'].join('\n');
    const { container } = renderMarkdown(
      ['<div lang="es">', 'Usa `a </div> <p>` así:', '```html', example, '```', '</div>'].join(
        '\n',
      ),
    );

    const [inline, block] = Array.from(container.querySelectorAll('code'));
    expect(inline.textContent).toBe('a </div> <p>');
    expect(block.textContent?.trim()).toBe(example);
    expect(container.querySelector('[lang]')).toHaveAttribute('lang', 'es');
  });
});
