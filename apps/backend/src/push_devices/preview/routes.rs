use axum::{
    Json,
    extract::State,
    http::{HeaderMap, header},
};
use solace_api_types::push_devices::{
    MailNotificationPreview, MailNotificationPreviewRequest, NotificationPreviewAuthorization,
    NotificationPreviewAuthorizationRequest,
};
use utoipa_axum::{router::OpenApiRouter, routes};

use super::{authorization::PreviewReader, service};
use crate::{
    auth::guard::RouteUser,
    error::AppError,
    http::{extract::ValidJson, zod},
    request_schema,
    state::AppState,
};

request_schema!(NotificationPreviewAuthorizationRequest => zod::object([("token", super::super::push_token())]).strict());
request_schema!(MailNotificationPreviewRequest => zod::object([("notificationJobId", zod::string().trim().min(1).max(128))]).strict());

pub fn routes() -> OpenApiRouter<AppState> {
    OpenApiRouter::new()
        .routes(routes!(authorize))
        .routes(routes!(preview))
}

#[utoipa::path(post, path = "/api/push/mail-preview-authorization", tag = "Push", operation_id = "authorizeMailNotificationPreview", request_body = NotificationPreviewAuthorizationRequest, responses((status = 200, body = NotificationPreviewAuthorization)))]
pub async fn authorize(
    user: RouteUser,
    State(state): State<AppState>,
    headers: HeaderMap,
    ValidJson(input): ValidJson<NotificationPreviewAuthorizationRequest>,
) -> Result<
    (
        [(header::HeaderName, &'static str); 1],
        Json<NotificationPreviewAuthorization>,
    ),
    AppError,
> {
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(service::authorize(&state, &user, &headers, input).await?),
    ))
}

#[utoipa::path(post, path = "/api/push/mail-preview", tag = "Push", operation_id = "getMailNotificationPreview", request_body = MailNotificationPreviewRequest, responses((status = 200, body = MailNotificationPreview)))]
pub async fn preview(
    reader: PreviewReader,
    State(state): State<AppState>,
    ValidJson(input): ValidJson<MailNotificationPreviewRequest>,
) -> Result<
    (
        [(header::HeaderName, &'static str); 1],
        Json<MailNotificationPreview>,
    ),
    AppError,
> {
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(service::preview(&state, &reader, input).await?),
    ))
}
