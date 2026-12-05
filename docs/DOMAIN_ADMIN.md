# Roles and the approval gate

Each mail domain can have one superadmin, any number of admins, and a queue of people waiting for a mailbox.

## How a domain gets a superadmin

- **New domain (no mailboxes yet):** the first person to set up a mailbox becomes the superadmin. From then on, anyone new has to be approved before they get an address.
- **Domain that already has mailboxes:** nothing changes. Anyone who can sign in may take a free address, as before. To manage such a domain, set `domainAdmin/superadmin` in its Realtime Database to the uid of someone who has a mailbox there. The gate is on from that moment.

## Who may do what

| | Superadmin | Admin | User |
|---|---|---|---|
| See the Users section in Settings | yes | yes | no |
| Approve or reject a request | yes | yes | no |
| Make a user an admin | yes | yes | no |
| Delete a user | yes | yes | no |
| Make an admin a user, or delete an admin | yes | no | no |
| Turn the approval gate on or off | yes | no | no |

Nobody can change their own access, and the superadmin cannot be changed or deleted from the page. To hand the role to someone else, edit `domainAdmin/superadmin` by hand.

Deleting a user frees every address they hold and stops new mail. Mail already stored for that person is not erased, and they can still read it with their sign-in.

On a domain with the gate on, an ordinary user who asks for a different address waits for approval too, and keeps the old address until then. Admins can clear the whole waiting list with Reject all.

## Where it lives

Everything is under `domainAdmin/` in the domain's Realtime Database, written only by the API (`api/domainAdmin.js`). The database rules must give clients no access to `domainAdmin/`, and must stop a client from creating `users/<uid>/profile`: a profile is what makes someone a member. `database.rules.json` in this repository does both. (A client can delete its own profile; the user list and deletion work from the `usernames/` index, so that hides nobody.)

API: `GET /api/adminState`, `GET /api/adminUsers`, `POST /api/adminAction` with `{ action, uid, role?, value? }` where `action` is `approve` (with the `username` being approved), `reject`, `rejectAll`, `setRole`, `removeUser` or `setApprovalRequired`.
