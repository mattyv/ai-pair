import { expect, it } from 'vitest';
import { HostedDeliveryUnknownError, HostedProviderError } from '../src/hosted_provider';

it('classifies uncertain delivery without implying a retry is safe', () => {
  const error = new HostedDeliveryUnknownError();
  expect(error).toBeInstanceOf(Error);
  expect(error.name).toBe('HostedDeliveryUnknownError');
  expect(error.message).toContain('delivery is unknown');
});

it('keeps provider failures in a fixed category without raw diagnostics', () => {
  const error = new HostedProviderError('sign_in_required');
  expect(error).toBeInstanceOf(Error);
  expect(error.name).toBe('HostedProviderError');
  expect(error.category).toBe('sign_in_required');
  expect(error.message).toBe('Hosted provider is unavailable.');
});
