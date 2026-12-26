-- 记住每台 VPS 上次部署用的参数（脚本/协议/端口/Argo/节点名），供界面回填。
ALTER TABLE vps ADD COLUMN deploy_options TEXT NOT NULL DEFAULT '';