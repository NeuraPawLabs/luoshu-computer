import {z} from 'zod';

export const nativeDevelopmentOriginSchema = z.string().max(512).refine(value => {
  try {
    const url = new URL(value);
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    return value === url.origin && (url.protocol === 'https:' || loopback && url.protocol === 'http:');
  } catch {
    return false;
  }
}, 'Expected a canonical HTTPS origin or loopback HTTP origin');

export const nativeDevelopmentDescriptorSchema = z.object({
  origin: nativeDevelopmentOriginSchema,
  binding_id: z.uuid(),
  device_id: z.uuid(),
  issuer: nativeDevelopmentOriginSchema,
}).strict();

export type NativeDevelopmentDescriptor = z.infer<typeof nativeDevelopmentDescriptorSchema>;
