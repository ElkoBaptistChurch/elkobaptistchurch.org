// Cloudflare Pages Function: forwards every /api/* request (the contact and
// prayer request forms) to the "ebc-forms" Worker in workers/forms/.
//
// Pages Functions can't use the send_email binding, so the form logic lives in
// that Worker. FORMS is a service binding set in the Pages dashboard:
// Workers & Pages → elkobaptistchurchorg → Settings → Bindings → Service binding.
export async function onRequest({ request, env }) {
  if (!env.FORMS) {
    console.error('FORMS service binding is not configured on this Pages project');
    return new Response(
      JSON.stringify({
        ok: false,
        code: 'failed',
        message:
          'Our form is temporarily unavailable. Please email us at elkobaptistchurch@gmail.com.',
      }),
      { status: 503, headers: { 'Content-Type': 'application/json; charset=utf-8' } },
    );
  }
  return env.FORMS.fetch(request);
}
