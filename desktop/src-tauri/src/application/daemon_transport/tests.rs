use super::*;
#[test]
fn window_permissions_apply_to_business_and_resource_requests() {
    let file = "project-file-4";
    let pet = DESKTOP_PET_LABEL;
    for label in ["main", file, pet, "unknown"] {
        assert!(!allowed(label, "POST", "/v1/system/prepare-update", false));
        for resource in [
            "/v1/system/preferences",
            "/v1/%73ystem/events",
            "/v1/system/terminal-root",
        ] {
            assert!(!allowed(label, "GET", resource, false));
            assert!(!allowed(label, "GET", resource, true));
        }
        for (method, path, asset) in [
            ("POST", "/v1/temporary/tasks", false),
            ("GET", "/v1/projects/p/tasks/t/attachments/a", true),
            ("POST", "/v1/projects/p/git/push", false),
            ("POST", "/v1/project-directories", false),
            ("GET", "/v1/system/backgrounds/a", true),
            ("GET", "/v1/metrics/events", false),
            ("GET", "/v1/web-access", false),
            ("PATCH", "/v1/web-access", false),
        ] {
            assert_eq!(
                allowed(label, method, path, asset),
                label == "main",
                "{path}"
            );
        }
        assert!(!allowed(label, "GET", "/v1/web-access", true));
        assert!(!allowed(label, "POST", "/v1/web-access", false));
        assert!(!allowed(label, "GET", "/v1/projects/p/tasks", true));
        assert!(!allowed(label, "POST", "/v1/projects/p/files/pdf", true));
        for (method, path) in [
            ("GET", "/v1/system/backgrounds"),
            ("POST", "/v1/system/backgrounds"),
            ("POST", "/v1/system/preferences"),
        ] {
            assert_eq!(allowed(label, method, path, false), label == "main");
            assert!(!allowed(label, method, path, true));
        }
        assert!(!allowed(label, "PUT", "/v1/system/preferences", false));
        assert!(!allowed(label, "POST", "/v1/system/terminal-root", false));
        assert!(!allowed(label, "POST", "/v1/system/backgrounds/a", false));
    }
    assert!(allowed(file, "GET", "/v1/projects/p/files/pdf", true));
    assert!(allowed(file, "POST", "/v1/temporary/files/text", false));
    assert!(!allowed(
        file,
        "POST",
        "/v1/projects/p/files/text/revision",
        false
    ));
    assert!(allowed(pet, "GET", "/v1/pets/assets/p", true));
    assert!(!allowed(pet, "GET", "/v1/temporary/files/text", false));
    assert!(allowed(pet, "GET", "/v1/pets", false));
}
#[test]
fn attachment_preview_cors_only_accepts_the_configured_origin() {
    let mut headers = http::HeaderMap::new();
    let app = "tauri://localhost";
    assert_eq!(allowed_origin(&headers, app), Some(None));
    headers.insert(http::header::ORIGIN, http::HeaderValue::from_static(app));
    assert_eq!(
        allowed_origin(&headers, app),
        Some(headers.get(http::header::ORIGIN))
    );
    for origin in ["null", "https://example.test", "http://localhost:1420"] {
        headers.insert(http::header::ORIGIN, http::HeaderValue::from_static(origin));
        assert_eq!(allowed_origin(&headers, app), None);
    }
}
