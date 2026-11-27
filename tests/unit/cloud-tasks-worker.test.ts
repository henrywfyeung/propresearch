// tests/unit/cloud-tasks-worker.test.ts
//
// Unit tests for:
//   1. enqueueReportTask()             → src/lib/tasks/cloudTasks.ts
//   2. POST /api/internal/run-report   → src/app/api/internal/run-report/route.ts

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockGetAccessToken = vi.fn().mockResolvedValue({ token: 'fake-adc-token' });
const mockGetClient = vi.fn().mockResolvedValue({ getAccessToken: mockGetAccessToken });

vi.mock('google-auth-library', () => ({
  GoogleAuth: vi.fn().mockImplementation(() => ({
    getClient: mockGetClient,
  })),
}));

vi.mock('@/agents/generateReport', () => ({
  runReport: vi.fn().mockResolvedValue(undefined),
}));

import { runReport } from '@/agents/generateReport';
import { POST } from '@/app/api/internal/run-report/route';
import { type ReportTaskPayload, enqueueReportTask } from '@/lib/tasks/cloudTasks';

const mockRunReport = vi.mocked(runReport);

const SAMPLE_PAYLOAD: ReportTaskPayload = {
  reportId: 'rid-42',
  userId: 'uid-1',
  rawAddress: '12 Awaba St, Mosman NSW 2088',
  rawSubject: { attrs: { beds: 3 }, photos: [] },
};

const ENV_KEYS = [
  'APP_ENV',
  'NODE_ENV',
  'SERVICE_ROLE',
  'CLOUD_TASKS_PROJECT',
  'CLOUD_TASKS_LOCATION',
  'CLOUD_TASKS_QUEUE',
  'CLOUD_TASKS_WORKER_URL',
  'CLOUD_TASKS_INVOKER_SA',
] as const;

type EnvSnapshot = Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>;

function snapshotEnv(): EnvSnapshot {
  const snap: EnvSnapshot = {};
  for (const key of ENV_KEYS) {
    snap[key] = process.env[key];
  }
  return snap;
}

function restoreEnv(snap: EnvSnapshot): void {
  const env = process.env as Record<string, string | undefined>;
  for (const key of ENV_KEYS) {
    const val = snap[key];
    if (val === undefined) {
      delete env[key];
    } else {
      env[key] = val;
    }
  }
}

describe('enqueueReportTask', () => {
  let savedEnv: EnvSnapshot;
  let mockFetch: ReturnType<typeof vi.fn<typeof fetch>>;

  beforeEach(() => {
    savedEnv = snapshotEnv();
    const env = process.env as Record<string, string | undefined>;
    for (const key of ENV_KEYS) {
      delete env[key];
    }
    mockRunReport.mockReset().mockResolvedValue(undefined);
    mockGetClient.mockClear();
    mockGetAccessToken.mockClear();
    mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(JSON.stringify({ name: 'task-1' }), { status: 200 }));
    vi.stubGlobal('fetch', mockFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    restoreEnv(savedEnv);
  });

  it('posts a Cloud Tasks v2 HTTP task with OIDC token and 900s dispatchDeadline', async () => {
    process.env.CLOUD_TASKS_PROJECT = 'fungi-family';
    process.env.CLOUD_TASKS_LOCATION = 'asia-southeast1';
    process.env.CLOUD_TASKS_QUEUE = 'propsearch-reports';
    process.env.CLOUD_TASKS_WORKER_URL =
      'https://propsearch-worker-505888948678.asia-southeast1.run.app/';
    process.env.CLOUD_TASKS_INVOKER_SA =
      'propsearch-tasks-invoker@fungi-family.iam.gserviceaccount.com';

    await enqueueReportTask(SAMPLE_PAYLOAD);

    expect(mockFetch).toHaveBeenCalledOnce();
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'https://cloudtasks.googleapis.com/v2/projects/fungi-family/locations/asia-southeast1/queues/propsearch-reports/tasks',
    );
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer fake-adc-token',
      'Content-Type': 'application/json',
    });

    const parsedBody = JSON.parse(init.body as string);
    expect(parsedBody.task.dispatchDeadline).toBe('900s');
    expect(parsedBody.task.httpRequest).toMatchObject({
      httpMethod: 'POST',
      url: 'https://propsearch-worker-505888948678.asia-southeast1.run.app/api/internal/run-report',
      headers: { 'Content-Type': 'application/json' },
      oidcToken: {
        serviceAccountEmail: 'propsearch-tasks-invoker@fungi-family.iam.gserviceaccount.com',
        audience: 'https://propsearch-worker-505888948678.asia-southeast1.run.app',
      },
    });
    const decodedPayload = JSON.parse(
      Buffer.from(parsedBody.task.httpRequest.body, 'base64').toString('utf8'),
    );
    expect(decodedPayload).toEqual(SAMPLE_PAYLOAD);
  });

  it('throws when the Cloud Tasks API returns a non-2xx status', async () => {
    process.env.CLOUD_TASKS_PROJECT = 'fungi-family';
    process.env.CLOUD_TASKS_LOCATION = 'asia-southeast1';
    process.env.CLOUD_TASKS_QUEUE = 'propsearch-reports';
    process.env.CLOUD_TASKS_WORKER_URL =
      'https://propsearch-worker-505888948678.asia-southeast1.run.app';
    process.env.CLOUD_TASKS_INVOKER_SA =
      'propsearch-tasks-invoker@fungi-family.iam.gserviceaccount.com';

    mockFetch.mockResolvedValueOnce(new Response('PERMISSION_DENIED', { status: 403 }));

    await expect(enqueueReportTask(SAMPLE_PAYLOAD)).rejects.toThrow(
      /Cloud Tasks enqueue failed \(403\)/,
    );
  });

  it('throws in production when CLOUD_TASKS_QUEUE is missing', async () => {
    process.env.APP_ENV = 'production';
    await expect(enqueueReportTask(SAMPLE_PAYLOAD)).rejects.toThrow(
      /Cloud Tasks is not configured/,
    );
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockRunReport).not.toHaveBeenCalled();
  });

  it('throws when CLOUD_TASKS_QUEUE is set but required companion env vars are missing', async () => {
    process.env.CLOUD_TASKS_QUEUE = 'propsearch-reports';
    await expect(enqueueReportTask(SAMPLE_PAYLOAD)).rejects.toThrow(
      /Incomplete Cloud Tasks configuration/,
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('falls back to running runReport in-process during local development', async () => {
    process.env.APP_ENV = 'development';
    await enqueueReportTask(SAMPLE_PAYLOAD);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockRunReport).toHaveBeenCalledOnce();
    expect(mockRunReport).toHaveBeenCalledWith('rid-42', {
      rawAddress: SAMPLE_PAYLOAD.rawAddress,
      rawSubject: SAMPLE_PAYLOAD.rawSubject,
    });
  });
});

describe('POST /api/internal/run-report', () => {
  let savedEnv: EnvSnapshot;

  beforeEach(() => {
    savedEnv = snapshotEnv();
    const env = process.env as Record<string, string | undefined>;
    for (const key of ENV_KEYS) {
      delete env[key];
    }
    mockRunReport.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    restoreEnv(savedEnv);
  });

  function makeWorkerRequest(body: unknown, authHeader?: string): Request {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (authHeader !== undefined) {
      headers.Authorization = authHeader;
    }
    return new Request('http://localhost/api/internal/run-report', {
      method: 'POST',
      headers,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  }

  it('returns 404 when SERVICE_ROLE is web (never exposed on public web tier)', async () => {
    process.env.APP_ENV = 'production';
    process.env.SERVICE_ROLE = 'web';
    const res = await POST(makeWorkerRequest(SAMPLE_PAYLOAD, 'Bearer oidc-jwt'));
    expect(res.status).toBe(404);
    expect(mockRunReport).not.toHaveBeenCalled();
  });

  it('fails closed with 404 in production when SERVICE_ROLE is unset', async () => {
    process.env.APP_ENV = 'production';
    const res = await POST(makeWorkerRequest(SAMPLE_PAYLOAD, 'Bearer oidc-jwt'));
    expect(res.status).toBe(404);
    expect(mockRunReport).not.toHaveBeenCalled();
  });

  it('returns 401 in production when Authorization Bearer header is absent', async () => {
    process.env.APP_ENV = 'production';
    process.env.SERVICE_ROLE = 'worker';
    const res = await POST(makeWorkerRequest(SAMPLE_PAYLOAD));
    expect(res.status).toBe(401);
    expect(mockRunReport).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON', async () => {
    process.env.APP_ENV = 'production';
    process.env.SERVICE_ROLE = 'worker';
    const res = await POST(makeWorkerRequest('{not-json', 'Bearer oidc-jwt'));
    expect(res.status).toBe(400);
    expect(mockRunReport).not.toHaveBeenCalled();
  });

  it('returns 400 on schema-invalid payload', async () => {
    process.env.APP_ENV = 'production';
    process.env.SERVICE_ROLE = 'worker';
    const res = await POST(makeWorkerRequest({ reportId: '' }, 'Bearer oidc-jwt'));
    expect(res.status).toBe(400);
    expect(mockRunReport).not.toHaveBeenCalled();
  });

  it('executes runReport and returns 200 { reportId } on valid worker request', async () => {
    process.env.APP_ENV = 'production';
    process.env.SERVICE_ROLE = 'worker';
    const res = await POST(makeWorkerRequest(SAMPLE_PAYLOAD, 'Bearer oidc-jwt'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ reportId: 'rid-42' });
    expect(mockRunReport).toHaveBeenCalledOnce();
    expect(mockRunReport).toHaveBeenCalledWith('rid-42', {
      rawAddress: SAMPLE_PAYLOAD.rawAddress,
      rawSubject: SAMPLE_PAYLOAD.rawSubject,
    });
  });
});
