// Submits forms marked `data-ebc-form` to the ebc-forms Worker with fetch(),
// so a visitor never loses what they typed if something goes wrong, and shows
// the result in the form's <FormStatus> region. Used by SpamGuard.astro.

type FormResult = {
  ok: boolean;
  code: string;
  message: string;
  errors?: Record<string, string>;
};

declare global {
  interface Window {
    turnstile?: { reset: (widget?: Element | string) => void };
  }
}

const FALLBACK_ERROR =
  'Something went wrong sending your message. Please try again, or email us at elkobaptistchurch@gmail.com.';

const NOT_READY =
  "We're still checking that you're not a robot. Please wait a moment and try again.";

// Messages for the no-JavaScript round trip (Worker redirects back with ?status=).
const STATUS_MESSAGES: Record<string, string> = {
  sent: 'Thank you! Your message was sent.',
  invalid: 'Please check the form and try again.',
  turnstile: "We couldn't confirm you're not a robot. Please try again.",
  rate: "You've sent several messages in a short time. Please wait a minute and try again.",
  failed: FALLBACK_ERROR,
  forbidden: FALLBACK_ERROR,
};

document.querySelectorAll<HTMLFormElement>('form[data-ebc-form]').forEach(setUpForm);

function setUpForm(form: HTMLFormElement) {
  const status = form.querySelector<HTMLElement>('[data-form-status]');
  const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]');
  const submitLabel = submit?.innerHTML ?? '';

  const stamp = form.querySelector<HTMLInputElement>('[data-form-ts]');
  if (stamp) stamp.value = String(Date.now());

  const returned = new URLSearchParams(location.search).get('status');
  if (returned && STATUS_MESSAGES[returned]) {
    if (returned === 'sent') showSent(form, status, STATUS_MESSAGES.sent);
    else showStatus(status, 'error', STATUS_MESSAGES[returned]);
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearFieldErrors(form);

    const token = form.querySelector<HTMLInputElement>('[name="cf-turnstile-response"]')?.value;
    if (!token) {
      showStatus(status, 'error', NOT_READY);
      return;
    }

    setBusy(submit, true, submitLabel);
    let result: FormResult | null = null;
    let ok = false;
    try {
      const response = await fetch(form.getAttribute('action') ?? '', {
        method: 'POST',
        body: new FormData(form),
        headers: { Accept: 'application/json' },
      });
      result = (await response.json().catch(() => null)) as FormResult | null;
      ok = response.ok && result?.ok === true;
    } catch {
      result = null;
    }

    if (ok && result) {
      showSent(form, status, result.message);
      return;
    }

    showStatus(status, 'error', result?.message || FALLBACK_ERROR);
    // Moves focus from the message to the first field that needs fixing.
    if (result?.errors) markFieldErrors(form, result.errors);
    // A Turnstile token works once; get a fresh one for the retry.
    window.turnstile?.reset(form.querySelector('.cf-turnstile') ?? undefined);
    setBusy(submit, false, submitLabel);
  });
}

function showStatus(status: HTMLElement | null, state: 'sent' | 'error', message: string) {
  if (!status) return;
  status.dataset.state = state;
  status.textContent = message;
  status.hidden = false;
  status.focus();
}

// Hide the fields and leave only the thank-you message.
function showSent(form: HTMLFormElement, status: HTMLElement | null, message: string) {
  for (const child of Array.from(form.children)) {
    if (child !== status) (child as HTMLElement).hidden = true;
  }
  showStatus(status, 'sent', message);
  status?.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

function setBusy(button: HTMLButtonElement | null, busy: boolean, label: string) {
  if (!button) return;
  button.disabled = busy;
  button.setAttribute('aria-busy', String(busy));
  button.classList.toggle('opacity-70', busy);
  button.innerHTML = busy ? 'Sending&hellip;' : label;
}

function markFieldErrors(form: HTMLFormElement, errors: Record<string, string>) {
  let first: HTMLElement | null = null;
  for (const [name, message] of Object.entries(errors)) {
    const field = form.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${CSS.escape(name)}"]`);
    if (!field) continue;
    const note = document.createElement('p');
    note.id = `${field.id || name}-error`;
    note.dataset.fieldError = '';
    note.className = 'text-sm text-burgundy-800 font-medium';
    note.textContent = message;
    field.insertAdjacentElement('afterend', note);
    field.setAttribute('aria-invalid', 'true');
    field.setAttribute('aria-describedby', note.id);
    first ??= field;
  }
  first?.focus();
}

function clearFieldErrors(form: HTMLFormElement) {
  form.querySelectorAll('[data-field-error]').forEach((note) => note.remove());
  form.querySelectorAll('[aria-invalid]').forEach((field) => {
    field.removeAttribute('aria-invalid');
    field.removeAttribute('aria-describedby');
  });
}

export {};
