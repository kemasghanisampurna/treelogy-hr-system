//! Every operation the API exposes, in one table.
//!
//! An operation is a name and one SQL statement. The statement receives the
//! request's arguments as a single `jsonb` parameter (`$1`) and returns a single
//! `jsonb` value; the database runs it as the signed-in user (see
//! [`crate::db::Db::call`]), so authorisation is not decided here but by the
//! row level security policies and `has_perm()` checks the HRIS already has.
//!
//! Modules are added here as they are ported from the Next.js app.

use std::{collections::HashMap, sync::OnceLock};

/// One operation of the API.
pub struct Op {
    /// Name used in the URL (`/api/q/<name>` or `/api/x/<name>`).
    pub name: &'static str,

    /// The statement: receives the arguments as `$1` (jsonb) and returns one jsonb value.
    pub sql: &'static str,

    /// Changes data: POST only, CSRF-checked.
    pub write: bool,
}

/// Declares an operation that only reads.
///
/// # Arguments
///
/// * `name` - Operation name.
/// * `sql` - Its statement.
///
/// # Returns
///
/// The operation.
const fn read(name: &'static str, sql: &'static str) -> Op {
    Op {
        name,
        sql,
        write: false,
    }
}

/// Declares an operation that changes data.
///
/// # Arguments
///
/// * `name` - Operation name.
/// * `sql` - Its statement.
///
/// # Returns
///
/// The operation.
const fn write(name: &'static str, sql: &'static str) -> Op {
    Op { name, sql, write: true }
}

/// The signed-in user: profile, role, effective permissions and employee record.
///
/// Mirrors `getSessionUser()` of the Next.js app, including its two extra rules:
/// field teams (farm, factory) always get `letters.view`, and a super admin (the
/// root e-mail or a flagged profile) carries the synthetic `superadmin` permission.
const ME: &str = r"
select jsonb_build_object(
  'id', auth.uid(),
  'email', s.email,
  'name', coalesce(e.name, initcap(regexp_replace(split_part(coalesce(nullif(s.email, ''), 'pengguna'), '@', 1), '[._-]+', ' ', 'g'))),
  'roleId', p.role_id,
  'roleName', coalesce(r.name, 'Karyawan'),
  'permissions', (
    select coalesce(jsonb_agg(distinct x order by x), '[]'::jsonb)
      from unnest(
        coalesce(r.permissions, array['dashboard.view'])
        || case when e.team in ('farm', 'factory') then array['letters.view'] else array[]::text[] end
        || case when s.super then array['superadmin'] else array[]::text[] end
      ) as x
  ),
  'employeeId', p.employee_id,
  'team', e.team,
  'isSuperAdmin', s.super
)
from (select coalesce(auth.jwt() ->> 'email', '') as email) as j
left join public.profiles p on p.id = auth.uid()
left join public.roles r on r.id = p.role_id
left join public.employees e on e.id = p.employee_id
cross join lateral (
  select j.email,
         lower(j.email) = 'kemasghani123@gmail.com' or coalesce(p.is_super_admin, false) as super
) as s
";

/// All operations.
///
/// Payment requests (migration 0094) and attendance (0095): the functions in the private `hris` schema
/// carry the validation, four-eyes approval and notifications; RLS decides
/// which rows each caller sees and may change.
pub static OPS: &[Op] = &[
    read("me", ME),
    read("payment.list", "select hris.payment_list()"),
    write("payment.create", "select hris.payment_create($1)"),
    write("payment.revise", "select hris.payment_revise($1)"),
    write("payment.decide", "select hris.payment_decide($1)"),
    write("payment.set_paid", "select hris.payment_set_paid($1)"),
    // Attendance (migration 0095). Called by the routes in `attendance.rs`, which
    // answer at the Next.js addresses; a reply's `_status` becomes the HTTP status.
    read("attendance.page", "select hris.attendance_page()"),
    write("attendance.clock", "select hris.attendance_clock($1)"),
    write("attendance.decide", "select hris.clock_approval_decide($1)"),
    read("attendance.bulk_read", "select hris.attendance_bulk_read($1)"),
    write("attendance.bulk", "select hris.attendance_bulk($1)"),
    write("attendance.settings_save", "select hris.attendance_settings_save($1)"),
    read("attendance.export", "select hris.attendance_export($1)"),
    write(
        "attendance.set_late_reason",
        "select hris.attendance_set_late_reason($1)",
    ),
    read("attendance.history", "select hris.attendance_history($1)"),
];

/// Looks an operation up by name.
///
/// # Arguments
///
/// * `name` - Operation name from the URL.
///
/// # Returns
///
/// The operation, or `None` when there is no such name.
pub fn find(name: &str) -> Option<&'static Op> {
    static INDEX: OnceLock<HashMap<&'static str, &'static Op>> = OnceLock::new();
    INDEX
        .get_or_init(|| OPS.iter().map(|op| (op.name, op)).collect())
        .get(name)
        .copied()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Operation names are unique, so a lookup can never pick the wrong one.
    #[test]
    fn operation_names_are_unique() {
        let mut names: Vec<_> = OPS.iter().map(|op| op.name).collect();
        names.sort_unstable();
        names.dedup();
        assert_eq!(names.len(), OPS.len());
    }

    /// The profile operation exists and is a read.
    #[test]
    fn me_is_a_read() {
        assert!(find("me").is_some_and(|op| !op.write));
        assert!(find("nope").is_none());
    }
}
