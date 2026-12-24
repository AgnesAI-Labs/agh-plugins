# agh-connect-trae
把本机登录的 Trae 账号接入 AGH：自动读取桌面版登录（storage.json 的 iCubeAuthInfo 用上游同一套静态 salt 在本地解密），注册 trae / trae-enterprise / trae-global 三个模型供应商（CN 主对话走加密的 agent-v3 create_agent_task），提供用量查询、每日签到、多账号失败重试与用量卡片；文生图默认不注册，需显式开启 imageOptIn；自动签到默认关闭。
