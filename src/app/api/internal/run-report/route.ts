// src/app/api/internal/run-report/route.ts — Private Cloud Tasks worker target.
//
// Security model (defense-in-depth):
//   1. Edge IAM: `propsearch-worker` is deployed with `public = false` (no
//      allUsers binding). Google Front End verifies the Cloud Tasks Google OIDC
//      token (`roles/run.invoker` held solely by `propsearch-tasks-invoker`)
//      before traffic ever reaches this container.
//   2. Service role gate: `propsearch-web` (which IS public) ships the same
//      Next.js bundle with `SERVICE_ROLE=web`, so this handler rejects any
//      request unless `SERVICE_ROLE=worker` (returning 404 on the web tier).
//   3. Bearer presence check in production as a guard against accidental public
//      exposure of the worker service.

export const runtime = 'nodejs';

import { runReport } from '@/agents/generateReport';
import { ReportTaskPayloadSchema } from '@/lib/tasks/cloudTasks';

export async function POST(req: Request): Promise<Response> {
  // Never expose the worker execution route on the public web tier.
  // Fail closed in production so an unset SERVICE_ROLE cannot expose the route.
  if (process.env.APP_ENV === 'production') {
    if (process.env.SERVICE_ROLE !== 'worker') {
      return Response.json({ error: 'Not found' }, { status: 404 });
    }
    // Cloud Run IAM validates the OIDC JWT at Google's edge on the private worker.
    // Require the Authorization Bearer header in production as defense-in-depth.
    const authHeader = req.headers.get('authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }
  } else if (process.env.SERVICE_ROLE && process.env.SERVICE_ROLE !== 'worker') {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = ReportTaskPayloadSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ error: parsed.error.flatten() }, { status: 400 });
  }

  const { reportId, rawAddress, rawSubject } = parsed.data;
  await runReport(reportId, { rawAddress, rawSubject });

  return Response.json({ reportId }, { status: 200 });
}
