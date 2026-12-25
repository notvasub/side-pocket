/** @vitest-environment jsdom */
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionStatus } from '../../src/shared/index.js';
import { SessionRow } from '../../web/src/components/SessionRow.js';

afterEach(cleanup);

describe('Home session run states', () => {
  it('marks running and idle independently of whether a session is unread', () => {
    const cases = [['running', 'Running'], ['idle', 'Idle'], ['suspended', 'Needs you'], ['errored', 'Failed'], ['interrupted', 'Stopped'], ['unknown', 'Unknown']] satisfies [SessionStatus, string][];
    render(<>{cases.map(([status]) => <SessionRow key={status} session={{
      id: status, parentId: null, status, unread: status === 'suspended', title: 'Sample ' + status,
      modelLabel: 'Model', createdAt: 0, updatedAt: 0, subagentCount: 0, archived: false
    }} />)}</>);
    for (const [status, label] of cases) {
      const row = screen.getByRole('link', { name: new RegExp('Sample ' + status) });
      expect(row.dataset.runState).toBe(status);
      expect(within(row).getByText(label).closest('.visually-hidden')).toBeNull();
      expect(row.querySelector('.session-row__dot')?.getAttribute('aria-hidden')).toBe('true');
    }
    expect(screen.getByRole('link', { name: /unread.+sample suspended/i })).toBeDefined();
  });
});
