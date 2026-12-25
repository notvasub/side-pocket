/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import type { SessionModelOptions } from '../../src/shared/index.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({ getSessionModels: vi.fn(), changeSessionModel: vi.fn(), prompt: vi.fn() }));
vi.mock('../../web/src/lib/app.js', () => ({ api: mock }));

import { Composer } from '../../web/src/components/Composer.js';
import { SessionModelPicker } from '../../web/src/components/SessionModelPicker.js';
import { ApiError } from '../../web/src/lib/api.js';

const options: SessionModelOptions = {
  current: { id: 'first/same-id', effort: 'high', speed: 'fast' },
  models: [
    { id: 'first/same-id', label: 'Shared Model · first', efforts: ['low', 'high', 'max'], isDefault: false },
    { id: 'second/same-id', label: 'Shared Model · second', efforts: ['low', 'medium', 'xhigh'], isDefault: false },
    { id: 'first/quick', label: 'Quick · first', efforts: ['off'], isDefault: false }
  ],
  blockedReason: null
};

function Harness({ busy = false }: { busy?: boolean }) {
  const [open, setOpen] = useState(false);
  const [model, setModel] = useState('Shared Model');
  return <>
    <Composer sessionId="s1" status={busy ? 'running' : 'idle'} modelLabel={model} queued={[]} steering={[]}
      modelPickerOpen={open} showInput onChangeModel={() => setOpen(true)} />
    {open && <SessionModelPicker sessionId="s1" modelLabel={model} sessionBusy={busy}
      onClose={() => setOpen(false)} onSaved={detail => { setModel(detail.modelLabel ?? ''); setOpen(false); }} />}
  </>;
}

beforeEach(() => {
  vi.resetAllMocks();
  mock.getSessionModels.mockResolvedValue(options);
  mock.changeSessionModel.mockResolvedValue({ id: 's1', modelLabel: 'Configured Model' });
});
afterEach(cleanup);

describe('same-session model picker', () => {
  it('chooses the exact provider and real reasoning level without sending or losing the draft', async () => {
    render(<Harness />);
    const draft = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
    fireEvent.change(draft, { target: { value: 'Preserved prompt' } });
    fireEvent.click(screen.getByRole('button', { name: 'Change model' }));
    const sheet = within(screen.getByRole('dialog', { name: 'Change model' }));
    fireEvent.click(await sheet.findByRole('radio', { name: 'Shared Model · second' }));
    const reasoning = sheet.getByRole('slider', { name: 'Reasoning' });
    expect(reasoning.getAttribute('aria-valuetext')).toBe('medium');
    fireEvent.change(reasoning, { target: { value: '2' } });
    fireEvent.click(sheet.getByRole('button', { name: 'Use model' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(mock.changeSessionModel).toHaveBeenCalledExactlyOnceWith('s1', {
      modelId: 'second/same-id', effort: 'xhigh', expected: options.current
    });
    expect(mock.prompt).not.toHaveBeenCalled();
    expect(draft.value).toBe('Preserved prompt');
    expect(screen.getByRole('button', { name: 'Change model' }).textContent).toBe('Configured Model');
  });

  it('keeps the chosen model and draft after failure and refetches the current selection before retry', async () => {
    mock.changeSessionModel.mockRejectedValueOnce(new ApiError(409, 'model_changed', 'Your Mac switched models.'));
    mock.getSessionModels.mockResolvedValueOnce(options).mockResolvedValueOnce({
      ...options, current: { id: 'first/same-id', effort: 'max', speed: 'fast' }
    });
    render(<Harness />);
    const draft = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
    fireEvent.change(draft, { target: { value: 'Do not send yet' } });
    fireEvent.click(screen.getByRole('button', { name: 'Change model' }));
    const sheet = within(screen.getByRole('dialog'));
    fireEvent.click(await sheet.findByRole('radio', { name: 'Quick · first' }));
    expect(sheet.queryByRole('slider')).toBeNull();
    fireEvent.click(sheet.getByRole('button', { name: 'Use model' }));
    await sheet.findByText('Your Mac switched models.');
    await waitFor(() => expect((sheet.getByRole('button', { name: 'Use model' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(sheet.getByRole('button', { name: 'Use model' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(mock.changeSessionModel).toHaveBeenLastCalledWith('s1', {
      modelId: 'first/quick', effort: 'off', expected: { ...options.current, effort: 'max' }
    });
    expect(draft.value).toBe('Do not send yet');
  });

  it('explains why the model cannot change during a run', async () => {
    render(<Harness busy />);
    fireEvent.click(screen.getByRole('button', { name: 'Change model' }));
    const sheet = within(screen.getByRole('dialog'));
    await sheet.findByRole('radiogroup');
    expect(sheet.getByText(/after the current run/)).toBeTruthy();
    expect((sheet.getByRole('button', { name: 'Use model' }) as HTMLButtonElement).disabled).toBe(true);
    expect(mock.changeSessionModel).not.toHaveBeenCalled();
  });
});
