/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import type { OptionsResponse } from '../../src/shared/index.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({ getOptions: vi.fn(), createSession: vi.fn(), navigate: vi.fn() }));
vi.mock('../../web/src/lib/app.js', () => ({
  api: { getOptions: mock.getOptions, createSession: mock.createSession }
}));
vi.mock('../../web/src/lib/router.js', () => ({ navigate: mock.navigate }));

import { NewSession } from '../../web/src/screens/NewSession.js';

const options: OptionsResponse = {
  models: [
    { id: 'vendor/standard', label: 'Standard · vendor', efforts: ['medium', 'high'], isDefault: true },
    { id: 'vendor/quick', label: 'Quick · vendor', efforts: [], isDefault: false }
  ],
  profiles: [
    { id: 'personal', label: 'Personal', connected: true },
    { id: 'other', label: 'Other', connected: true }
  ],
  projects: [{ id: 'p1', name: 'Notes' }],
  defaults: { modelId: 'vendor/standard', profileId: 'personal', effort: 'medium', permissionMode: 'guard' }
};

function Harness() {
  const [active, setActive] = useState(false);
  const [prompt, setPrompt] = useState('');
  return <>
    <button onClick={() => setActive(true)}>New session</button>
    <NewSession connection="open" active={active} prompt={prompt} onPrompt={setPrompt} onDismiss={() => setActive(false)} />
  </>;
}

beforeEach(() => {
  vi.resetAllMocks();
  mock.getOptions.mockResolvedValue(options);
  mock.createSession.mockResolvedValue({ id: 'new1' });
});
afterEach(cleanup);

describe('new session sheet', () => {
  it('submits the unmodified bridge defaults', async () => {
    render(<Harness />);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'New session' }));
    const prompt = screen.getByRole('textbox', { name: 'Prompt' });
    await screen.findByRole('radiogroup', { name: 'Model' });
    fireEvent.change(prompt, { target: { value: '  Check this  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start session' }));

    await waitFor(() => expect(mock.navigate).toHaveBeenCalledWith('/s/new1', { replace: true }));
    expect(mock.createSession).toHaveBeenCalledExactlyOnceWith({
      prompt: 'Check this',
      modelId: 'vendor/standard',
      effort: 'medium',
      profileId: 'personal',
      permissionMode: 'guard'
    });
  });

  it('keeps the draft across a failed start, and omits effort for a model without any', async () => {
    mock.createSession.mockRejectedValueOnce(new Error('Mock failure'));
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'New session' }));
    const prompt = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Prompt' });
    fireEvent.change(prompt, { target: { value: 'Keep me' } });
    const dialog = screen.getByRole('dialog', { name: 'New session' });
    fireEvent.click(await within(dialog).findByRole('radio', { name: 'Quick' }));
    expect(screen.queryByRole('slider')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Start session' }));

    await screen.findByRole('alert');
    expect(prompt.value).toBe('Keep me');
    fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
    await waitFor(() => expect(mock.navigate).toHaveBeenCalledWith('/s/new1', { replace: true }));
    expect(mock.createSession).toHaveBeenNthCalledWith(2, {
      prompt: 'Keep me',
      modelId: 'vendor/quick',
      profileId: 'personal',
      permissionMode: 'guard'
    });
  });
  it('keeps the prompt across dismiss and reopens with the exact chosen options', async () => {
    render(<Harness />);
    const launch = screen.getByRole('button', { name: 'New session' });
    fireEvent.click(launch);
    fireEvent.change(screen.getByRole('textbox', { name: 'Prompt' }), { target: { value: 'Stay here' } });
    fireEvent.change(await screen.findByRole('slider', { name: 'Reasoning' }), { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(launch);
    const dialog = screen.getByRole('dialog', { name: 'New session' });
    expect((within(dialog).getByRole('textbox', { name: 'Prompt' }) as HTMLTextAreaElement).value).toBe('Stay here');
    expect(within(dialog).getByRole('slider', { name: 'Reasoning' }).getAttribute('aria-valuetext')).toBe('high');
    const details = within(dialog).getByText('Session options', { exact: true }).closest('details')!;
    details.open = true;
    fireEvent.change(within(dialog).getByLabelText('Browser profile'), { target: { value: 'other' } });
    fireEvent.change(within(dialog).getByLabelText('Project'), { target: { value: 'p1' } });
    fireEvent.change(within(dialog).getByLabelText(/^Permissions/), { target: { value: 'read-only' } });
    fireEvent.click(within(dialog).getByRole('switch', { name: /Incognito/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start session' }));
    await waitFor(() => expect(mock.createSession).toHaveBeenCalledExactlyOnceWith({
      prompt: 'Stay here', modelId: 'vendor/standard', effort: 'high', profileId: 'other',
      permissionMode: 'read-only', projectId: 'p1', incognito: true
    }));
  });

});
