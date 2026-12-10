module.exports = {
  apps: [
    {
      name: 'bot-dev',
      script: 'npm',
      args: 'run dev',
      env_file: '.env.dev',
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '500M',
      kill_timeout: 15000, // bot.ts waits up to 10s for running jobs on SIGINT
      error_file: './logs/pm2-dev-error.log',
      out_file: './logs/pm2-dev-out.log',
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
      merge_logs: true,
    },
    {
      name: 'bot-prod',
      script: 'node',
      args: 'dist/bot.js',
      env_file: '.env.prod',
      env: { NODE_ENV: 'prod' },
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '500M',
      kill_timeout: 15000, // bot.ts waits up to 10s for running jobs on SIGINT
      error_file: './logs/pm2-prod-error.log',
      out_file: './logs/pm2-prod-out.log',
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
      merge_logs: true,
    },
  ],
};
