import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { TOKEN_SCOPES } from '@lightgit/shared';
import { renderMarkdown, highlightLines } from '@lightgit/markdown';

export const metaRoutes: FastifyPluginAsyncZod = async (app) => {
  const { ctx } = app;

  app.get('/meta', { schema: { tags: ['meta'], summary: 'Get public site info' } }, async () => {
    const c = ctx.config;
    return {
      appName: ctx.settings.appName,
      setupRequired: ctx.services.setup.isRequired,
      baseUrl: c.server.base_url,
      version: '0.1.0',
      allowRegistration: ctx.settings.allowRegistration,
      siteNotice: ctx.settings.siteNotice,
      maintenanceMode: ctx.settings.maintenanceMode,
      ssh: { enabled: c.ssh.enabled, domain: c.ssh.domain, port: c.ssh.public_port, user: c.ssh.user },
      lfs: c.lfs.enabled,
      twoFactor: { enabled: c.security.two_factor.enabled, enforce: c.security.two_factor.enforce },
      features: {
        actions: c.actions.enabled,
        packages: c.packages.enabled,
        packageTypes: c.packages.enabled_types,
        webhooks: c.webhook.enabled,
        mirror: c.repository.allow_mirror,
        fork: c.repository.allow_fork,
      },
      ui: {
        defaultTheme: c.ui.default_theme,
        primaryColor: c.ui.primary_color,
        codeThemeLight: c.ui.code_theme_light,
        codeThemeDark: c.ui.code_theme_dark,
        pageSize: c.ui.page_size,
        enableAnimations: c.ui.enable_animations,
        customFooter: c.ui.custom_footer,
      },
      mergeStyles: c.repository.allowed_merge_styles,
      tokenScopes: TOKEN_SCOPES,
    };
  });

  const themes = () => ({ light: ctx.config.ui.code_theme_light, dark: ctx.config.ui.code_theme_dark });

  app.post(
    '/markdown',
    {
      schema: {
        tags: ['meta'],
        summary: 'Render GitHub-flavoured Markdown to sanitized HTML',
        body: z.object({
          text: z.string().max(1024 * 1024),
          /** owner/repo context for #123 references and relative links */
          context: z.string().regex(/^[^/\s]+\/[^/\s]+$/).optional(),
          ref: z.string().max(255).optional(),
          path: z.string().max(4096).optional(),
          interactiveTasks: z.boolean().default(false),
        }),
      },
      config: { skipCsrf: true },
    },
    async (req) => {
      const [owner, repo] = req.body.context ? req.body.context.split('/') : [undefined, undefined];
      const dir = req.body.path ? req.body.path.split('/').slice(0, -1).join('/') : '';
      const ref = req.body.ref ? encodeURIComponent(req.body.ref) : '';
      const html = await renderMarkdown(
        req.body.text,
        {
          ...(owner && repo ? { owner, repo } : {}),
          ...(owner && repo && ref ? { baseUrl: `/${owner}/${repo}/src/${ref}${dir ? `/${dir}` : ''}`, rawBaseUrl: `/api/v1/repos/${owner}/${repo}/raw${dir ? `/${dir}` : ''}?ref=${ref}` } : {}),
          interactiveTasks: req.body.interactiveTasks,
        },
        themes(),
      );
      return { html };
    },
  );

  app.post(
    '/highlight',
    {
      schema: {
        tags: ['meta'],
        summary: 'Syntax-highlight source code into per-line HTML (dual light/dark theme)',
        body: z.object({ code: z.string().max(1024 * 1024), language: z.string().max(50).nullable().default(null) }),
      },
      config: { skipCsrf: true },
    },
    async (req) => ({ lines: await highlightLines(req.body.code, req.body.language, themes()) }),
  );

  app.get('/healthz', { schema: { tags: ['meta'], hide: true } }, async () => ({ status: 'ok' }));
};
