// src/lib/tasks/cloudTasks.ts — enqueue report generation jobs via GCP Cloud Tasks.
//
// Replaces Inngest with a 100% native GCP async queue (AWS SQS + IAM push
// equivalent):
//   - Production (Cloud Run): calls the Cloud Tasks v2 REST API authenticated via
//     Application Default Credentials (propsearch-web SA holds
//     roles/cloudtasks.enqueuer + roles/iam.serviceAccountUser on the invoker SA).
//     Cloud Tasks signs each HTTP POST to the private propsearch-worker service
//     with a Google OIDC token — zero signing keys or public worker exposure.
//   - Local dev (when CLOUD_TASKS_QUEUE is unset outside production): runs
//     runReport asynchronously in-process so `pnpm dev` needs no GCP setup.

import { GoogleAuth } from 'google-auth-library';
import { z } from 'zod';

export const ReportTaskPayloadSchema = z.object({
  reportId: z.string().min(1),
  userId: z.string().min(1),
  rawAddress: z.string().min(1),
  rawSubject: z.unknown(),
});

export type ReportTaskPayload = z.infer<typeof ReportTaskPayloadSchema>;

const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const TASK_DISPATCH_DEADLINE = '900s';

let authClient: GoogleAuth | null = null;

async function getAccessToken(): Promise<string> {
  authClient ??= new GoogleAuth({ scopes: [CLOUD_PLATFORM_SCOPE] });
  const client = await authClient.getClient();
  const { token } = await client.getAccessToken();
  if (!token) {
    throw new Error('Failed to mint Google ADC access token for Cloud Tasks');
  }
  return token;
}

export async function enqueueReportTask(payload: ReportTaskPayload): Promise<void> {
  const queue = process.env.CLOUD_TASKS_QUEUE;

  if (!queue) {
    if (process.env.APP_ENV === 'production' || process.env.NODE_ENV === 'production') {
      throw new Error(
        'Cloud Tasks is not configured: set CLOUD_TASKS_PROJECT, CLOUD_TASKS_LOCATION, CLOUD_TASKS_QUEUE, CLOUD_TASKS_WORKER_URL, and CLOUD_TASKS_INVOKER_SA',
      );
    }
    // Local dev fallback: run in-process asynchronously without GCP credentials.
    const { runReport } = await import('@/agents/generateReport');
    void runReport(payload.reportId, {
      rawAddress: payload.rawAddress,
      rawSubject: payload.rawSubject,
    });
    return;
  }

  const project = process.env.CLOUD_TASKS_PROJECT;
  const location = process.env.CLOUD_TASKS_LOCATION;
  const workerUrl = process.env.CLOUD_TASKS_WORKER_URL?.replace(/\/+$/, '');
  const invokerSa = process.env.CLOUD_TASKS_INVOKER_SA;

  if (!project || !location || !workerUrl || !invokerSa) {
    throw new Error(
      'Incomplete Cloud Tasks configuration: CLOUD_TASKS_PROJECT, CLOUD_TASKS_LOCATION, CLOUD_TASKS_WORKER_URL, and CLOUD_TASKS_INVOKER_SA are required when CLOUD_TASKS_QUEUE is set',
    );
  }

  const token = await getAccessToken();
  const endpoint = `https://cloudtasks.googleapis.com/v2/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(location)}/queues/${encodeURIComponent(queue)}/tasks`;

  const bodyBase64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      task: {
        dispatchDeadline: TASK_DISPATCH_DEADLINE,
        httpRequest: {
          httpMethod: 'POST',
          url: `${workerUrl}/api/internal/run-report`,
          headers: {
            'Content-Type': 'application/json',
          },
          body: bodyBase64,
          oidcToken: {
            serviceAccountEmail: invokerSa,
            audience: workerUrl,
          },
        },
      },
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Cloud Tasks enqueue failed (${res.status}): ${errText.slice(0, 300)}`);
  }
}
