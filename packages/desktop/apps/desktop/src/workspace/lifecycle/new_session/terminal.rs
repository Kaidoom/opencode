//! A draft needs a server session to own its PTYs. Reuse the start lifecycle without an
//! outbox row, so a new worktree resolves before either the session or the shell is created.

use super::{Event, Held, Place};
use crate::servers::runtime;
use crate::session::composer::secrets;
use crate::{App, Route};
use rune::Tx;

impl App {
    pub(crate) fn can_open_terminal(&self) -> bool {
        self.active_session_id().is_some()
            || (matches!(*self.route, Route::Draft(_)) && self.can_write() && !self.draft_dir().is_empty())
    }

    pub(crate) fn ensure_terminal_session(&mut self, tx: &mut Tx) -> bool {
        if self.active_session_id().is_some() {
            return true;
        }
        if !self.can_open_terminal() {
            return false;
        }
        let place = self.start_place();
        let directory = match &place {
            Place::Existing(dir) => dir,
            Place::New { from, .. } => from,
        };
        let id = opencode_kit::client::session_id();
        let server = runtime::active(self).clone();
        crate::windows::peer::watch_session(self, &id);
        let scope = secrets::scope_key(self);
        let draft = self.prepare_start(&id, directory, tx);

        // Keep the live editor, including its selection, undo history and attachments.
        let restore = self.kernel.slots.get_mut(&crate::restore::RESTORE);
        restore.reset_draft_debounce();
        if let Some(key) = &draft {
            restore.clear_draft_memory(key);
        }
        restore.shown = Some(id.clone());
        restore.set_draft_owner(id.clone(), server.clone());
        let attached = secrets::take_attached_for(self, &scope);
        secrets::restore_for(self, secrets::session_scope_key(&server, &id), attached);

        let now = *self.clock;
        let effects = self.queue.starts.step(&id, Event::Begin {
            server, place, draft, held: None, toggling: Vec::new(), now,
        });
        self.open_with(&id, crate::session::meta::open::OpenCommit::KeepMotion, tx);
        self.pages.mark_exhausted(&id);
        self.start_effects(&id, effects, tx);
        true
    }

    pub(super) fn restore_terminal_draft(&mut self, session: &str, draft: &str) {
        let server = runtime::active(self);
        let from = secrets::session_scope_key(server, session);
        let to = format!("draft:{}\0{draft}", server.as_str());
        let attached = secrets::take_attached_for(self, &from);
        secrets::restore_for(self, to, attached);
        self.promote_draft_blobs(session, draft);
    }

    pub(super) fn create_from_draft(&mut self, id: &str, directory: String, held: Option<Held>) {
        if let Some(held) = held {
            self.set_start_directory(id, &directory);
            self.release_prepared(&held.id, Some(directory));
            return;
        }

        let Some(info) = self.session_untracked(id) else { return };
        let agent = (!info.agent.is_empty()).then(|| info.agent.to_string());
        let model = info.model.clone();
        let session = id.to_owned();
        let key = runtime::active(self).clone();
        self.job_async(move |srv| async move {
            let result = srv.create_session_as(&session, &directory, agent.as_deref(), model.as_deref()).await;
            Box::new(move |s: &mut App, tx: &mut Tx| {
                runtime::with_server(s, &key, |s| match result {
                    Ok(mut info) => { s.created_ack(&mut info, tx); }
                    Err(error) => { s.start_failed(&session, "", &error, tx); }
                });
            }) as crate::jobs::Apply
        });
    }
}
