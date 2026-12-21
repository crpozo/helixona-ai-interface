import * as cdk from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import { NagSuppressions } from 'cdk-nag';
import { Construct } from 'constructs';
import { CATALOG_MODEL_IDS, DeployConfig, resourceName, taskRoleName } from './config.js';
import type { HelixonaTables } from './foundation-stack.js';
import { addWafLogging, managedRule, rateLimitRule } from './waf.js';

export interface AppStackProps extends cdk.StackProps {
  readonly config: DeployConfig;
  readonly phiKey: kms.IKey;
  readonly tables: HelixonaTables;
  readonly attachmentsBucket: s3.IBucket;
  readonly logsBucket: s3.IBucket;
  readonly sessionSecret: secretsmanager.ISecret;
  readonly cognitoClientSecret: secretsmanager.ISecret;
  readonly anthropicApiKeySecret: secretsmanager.ISecret;
  readonly anthropicAdminApiKeySecret: secretsmanager.ISecret;
  readonly openAiApiKeySecret: secretsmanager.ISecret;
  readonly apiRepository: ecr.IRepository;
  readonly userPool: cognito.IUserPool;
  readonly userPoolClient: cognito.IUserPoolClient;
  readonly cognitoDomainUrl: string;
  readonly vpc: ec2.IVpc;
  readonly appSubnets: ec2.SubnetSelection;
  readonly albSecurityGroup: ec2.ISecurityGroup;
  /** Second ALB security group with the HTTPS ingress (only when a certificate is configured). */
  readonly albHttpsSecurityGroup?: ec2.ISecurityGroup;
  readonly appSecurityGroup: ec2.ISecurityGroup;
}

const ORIGIN_VERIFY_HEADER = 'X-Origin-Verify';

/**
 * Cómputo y borde: ECS Fargate (un contenedor Node que sirve API + SPA), ALB, CloudFront + WAF.
 */
/** Request paths whose bodies carry free clinical text; the Core Rule Set does not inspect them. */
export const FREE_TEXT_PATHS = ['/api/conversations', '/api/import/', '/api/projects'];

export class AppStack extends cdk.Stack {
  readonly cluster: ecs.Cluster;
  readonly service: ecs.FargateService;
  readonly taskRole: iam.Role;
  readonly loadBalancer: elbv2.ApplicationLoadBalancer;
  readonly targetGroup: elbv2.ApplicationTargetGroup;
  readonly distribution: cloudfront.Distribution;
  readonly appLogGroup: logs.LogGroup;

  constructor(scope: Construct, id: string, props: AppStackProps) {
    super(scope, id, props);
    const cfg = props.config;
    const { stage } = cfg;

    // El WebACL de CloudFront (scope CLOUDFRONT) y su logging solo pueden crearse en us-east-1.
    // Desplegar la app en otra región requeriría un stack aparte en us-east-1 (crossRegionReferences).
    if (!cdk.Token.isUnresolved(this.region) && this.region !== 'us-east-1') {
      throw new Error(`AppStack debe desplegarse en us-east-1 (WAF de CloudFront); región actual: ${this.region}`);
    }

    // --------------------------------------------------------------- Logs
    this.appLogGroup = new logs.LogGroup(this, 'AppLogGroup', {
      logGroupName: `/helixona/${stage}/api`,
      retention: logs.RetentionDays.ONE_YEAR,
      encryptionKey: props.phiKey,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // --------------------------------------------------------- IAM (tarea)
    // Nombre fijo: la política de la CMK (FoundationStack) deniega `kms:Decrypt` a todo lo que no sea este rol.
    this.taskRole = new iam.Role(this, 'TaskRole', {
      roleName: taskRoleName(stage),
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      description: 'Rol de la tarea Fargate de la API (mínimo privilegio, §8 del contrato)',
    });
    this.attachTaskPolicies(props);

    const executionRole = new iam.Role(this, 'ExecutionRole', {
      roleName: resourceName(stage, 'exec-role'),
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      description: 'Rol de ejecución ECS: pull de ECR, secretos y logs',
    });
    props.apiRepository.grantPull(executionRole);
    this.appLogGroup.grantWrite(executionRole);
    // Descifrado de secretos e imágenes vía servicio (el key policy de la CMK confía en IAM de la cuenta).
    executionRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DecryptSecretsAndImagesViaService',
        actions: ['kms:Decrypt'],
        resources: [props.phiKey.keyArn],
        conditions: { StringEquals: { 'kms:ViaService': [`secretsmanager.${this.region}.amazonaws.com`, `ecr.${this.region}.amazonaws.com`] } },
      }),
    );

    // ----------------------------------------------------------------- ECS
    this.cluster = new ecs.Cluster(this, 'Cluster', {
      clusterName: resourceName(stage, 'cluster'),
      vpc: props.vpc,
      containerInsightsV2: ecs.ContainerInsights.ENHANCED,
      enableFargateCapacityProviders: true,
    });

    const taskDef = new ecs.FargateTaskDefinition(this, 'TaskDef', {
      family: resourceName(stage, 'api'),
      // Large attachments (up to 100 MB, read page by page) are opened in memory: 1 vCPU / 4 GB.
      cpu: 1024,
      memoryLimitMiB: 4096,
      taskRole: this.taskRole,
      executionRole,
      runtimePlatform: { cpuArchitecture: ecs.CpuArchitecture.X86_64, operatingSystemFamily: ecs.OperatingSystemFamily.LINUX },
    });

    // Los secretos se importan por ARN completo (sin clave KMS asociada): así el `grantRead` que hace
    // la definición del contenedor sobre el rol de ejecución no toca el key policy de la CMK
    // (FoundationStack), lo que crearía un ciclo Foundation <-> App. El descifrado vía Secrets
    // Manager se concede explícitamente al rol de ejecución (más arriba).
    const sessionSecretRef = secretsmanager.Secret.fromSecretCompleteArn(this, 'SessionSecretRef', props.sessionSecret.secretArn);
    const cognitoClientSecretRef = secretsmanager.Secret.fromSecretCompleteArn(this, 'CognitoClientSecretRef', props.cognitoClientSecret.secretArn);
    const anthropicApiKeySecretRef = secretsmanager.Secret.fromSecretCompleteArn(this, 'AnthropicApiKeySecretRef', props.anthropicApiKeySecret.secretArn);
    const anthropicAdminApiKeySecretRef = secretsmanager.Secret.fromSecretCompleteArn(this, 'AnthropicAdminApiKeySecretRef', props.anthropicAdminApiKeySecret.secretArn);
    // The OpenAI key lives in a secret the account owner creates by hand in this Region (plaintext, the
    // key alone, default encryption key): the stack only reads it by name. It must exist before a deploy.
    const openAiApiKeySecretRef = secretsmanager.Secret.fromSecretNameV2(this, 'OpenAiKeySecretRef', `${resourceName(stage, 'openai-key')}-2`);

    // Bug reports from the sidebar: the API publishes them to this topic and the maintainer's inbox is
    // subscribed (SNS asks that address to confirm once). Its own key: the PHI key stays with the data.
    const feedbackKey = new kms.Key(this, 'FeedbackKey', {
      alias: `alias/${resourceName(stage, 'feedback')}`,
      description: `CMK for the bug-report SNS topic - ${stage}`,
      enableKeyRotation: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    const feedbackTopic = new sns.Topic(this, 'FeedbackTopic', {
      topicName: resourceName(stage, 'feedback'),
      displayName: `Helixona ${stage} bug reports`,
      masterKey: feedbackKey,
      enforceSSL: true,
    });
    if (cfg.feedbackEmail) feedbackTopic.addSubscription(new subscriptions.EmailSubscription(cfg.feedbackEmail));
    else cdk.Annotations.of(this).addWarningV2('helixona:no-feedback-email', 'No feedbackEmail in context: bug reports have no recipient.');
    feedbackTopic.grantPublish(this.taskRole);
    // The Administration page shows whether the inbox confirmed its subscription and can ask for the email again.
    this.taskRole.addToPolicy(new iam.PolicyStatement({ sid: 'FeedbackSubscription', actions: ['sns:ListSubscriptionsByTopic', 'sns:Subscribe'], resources: [feedbackTopic.topicArn] }));

    const containerPort = 3000;
    const containerProtocol = cfg.tlsToContainer ? 'https' : 'http';
    const tableNames = props.tables;
    const container = taskDef.addContainer('api', {
      containerName: 'api',
      // Imagen construida por CI (deploy.yml) y publicada en el ECR de FoundationStack.
      // `ContainerImage.fromAsset(<raíz del monorepo>, { file: 'packages/api/Dockerfile' })` sería la
      // alternativa, pero exige Docker en el synth y hashear el monorepo completo.
      image: ecs.ContainerImage.fromEcrRepository(props.apiRepository, cfg.imageTag),
      essential: true,
      readonlyRootFilesystem: true,
      // Fargate's maximum: a turn in flight gets up to this long to finish when the task is replaced.
      stopTimeout: cdk.Duration.seconds(120),
      portMappings: [{ containerPort, protocol: ecs.Protocol.TCP, name: 'http' }],
      logging: ecs.LogDrivers.awsLogs({ logGroup: this.appLogGroup, streamPrefix: 'api', mode: ecs.AwsLogDriverMode.NON_BLOCKING }),
      healthCheck: {
        // Sin shell ni curl en imágenes distroless: forma exec (`CMD`) y Node hace la sonda.
        command: [
          'CMD',
          'node',
          '-e',
          `fetch('${containerProtocol}://127.0.0.1:${containerPort}/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))`,
        ],
        interval: cdk.Duration.seconds(30),
        timeout: cdk.Duration.seconds(5),
        retries: 3,
        startPeriod: cdk.Duration.seconds(30),
      },
      environment: {
        NODE_ENV: 'production',
        PORT: String(containerPort),
        APP_BASE_URL: cfg.appBaseUrl,
        AUTH_MODE: 'cognito',
        COGNITO_REGION: this.region,
        COGNITO_USER_POOL_ID: props.userPool.userPoolId,
        COGNITO_CLIENT_ID: props.userPoolClient.userPoolClientId,
        COGNITO_DOMAIN: props.cognitoDomainUrl,
        SESSION_IDLE_SECONDS: '900',
        SESSION_ABSOLUTE_SECONDS: '43200',
        STORE_MODE: 'dynamo',
        TABLE_CONVERSATIONS: tableNames.conversations.tableName,
        TABLE_MESSAGES: tableNames.messages.tableName,
        TABLE_SESSIONS: tableNames.sessions.tableName,
        TABLE_AUDIT: tableNames.audit.tableName,
        TABLE_USAGE: tableNames.usage.tableName,
        TABLE_PROJECTS: tableNames.projects.tableName,
        TABLE_TRAINING: tableNames.training.tableName,
        TABLE_SETTINGS: tableNames.settings.tableName,
        // The version the server reports (/api/health): a page left open notices a deploy and asks to reload.
        APP_VERSION: cfg.imageTag,
        BILLING_VIEWER_EMAILS: cfg.billingViewerEmails,
        // OpenAI's models, served by Amazon Bedrock with the task role (covered by the AWS agreement).
        // OpenAI's own API (key in the secret, under the clinic's BAA with OpenAI). 'true' serves them from Bedrock instead.
        OPENAI_VIA_BEDROCK: 'false',
        // Who may use which models (administrators can adjust a person from the Administration page).
        MODEL_ACCESS: cfg.modelAccess,
        AWS_REGION: this.region,
        LLM_MODE: cfg.llmMode,
        EFFORT: 'medium',
        MAX_TOKENS: '64000',
        THINKING_DISPLAY: 'omitted',
        // Claude Sonnet 5.6 / Opus 5.6 / Fable 5.2 have a 1M-token context; leave headroom for output and thinking.
        CONTEXT_LIMIT_TOKENS: '900000',
        SHEET_MODEL_CHARS: '300000',
        // Large PDFs take longer before the first token arrives.
        FIRST_EVENT_TIMEOUT_MS: '180000',
        // PDFs that do not fit one request whole are transcribed a few pages at a time by Sonnet 5.6
        // (READER_*), so a message can carry many large files.
        MAX_ATTACHMENT_MB: '100',
        MAX_ATTACHMENTS_PER_MESSAGE: '20',
        READER_MODEL_ALIAS: 'sonnet',
        READER_EFFORT: 'low',
        READER_CONCURRENCY: '6',
        READER_FILE_CONCURRENCY: '2',
        // Leaves room outside the JavaScript heap for file buffers.
        NODE_OPTIONS: '--max-old-space-size=2560',
        // Per person and day, estimated at catalog prices; a question over a large file on Opus costs about $1 to $2.
        DAILY_QUOTA_USD: '250',
        RETENTION_DAYS: String(cfg.retentionDays),
        LLM_TIMEOUT_MS: '600000',
        LOG_LEVEL: 'info',
        ATTACHMENTS_BUCKET: props.attachmentsBucket.bucketName,
        FEEDBACK_TOPIC_ARN: feedbackTopic.topicArn,
        ...(cfg.feedbackEmail ? { FEEDBACK_EMAIL: cfg.feedbackEmail } : {}),
        TLS_TO_CONTAINER: String(cfg.tlsToContainer),
      },
      secrets: {
        SESSION_SECRET: ecs.Secret.fromSecretsManager(sessionSecretRef),
        COGNITO_CLIENT_SECRET: ecs.Secret.fromSecretsManager(cognitoClientSecretRef),
        ...(cfg.llmMode === 'anthropic' ? { ANTHROPIC_API_KEY: ecs.Secret.fromSecretsManager(anthropicApiKeySecretRef) } : {}),
        ANTHROPIC_ADMIN_API_KEY: ecs.Secret.fromSecretsManager(anthropicAdminApiKeySecretRef),
        OPENAI_API_KEY: ecs.Secret.fromSecretsManager(openAiApiKeySecretRef),
      },
    });
    // Sistema de archivos de solo lectura: /tmp escribible para Node.
    taskDef.addVolume({ name: 'tmp' });
    container.addMountPoints({ containerPath: '/tmp', sourceVolume: 'tmp', readOnly: false });

    this.service = new ecs.FargateService(this, 'Service', {
      serviceName: resourceName(stage, 'api'),
      cluster: this.cluster,
      taskDefinition: taskDef,
      desiredCount: cfg.desiredCount,
      assignPublicIp: false,
      enableExecuteCommand: false,
      vpcSubnets: props.appSubnets,
      securityGroups: [props.appSecurityGroup],
      platformVersion: ecs.FargatePlatformVersion.LATEST,
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      circuitBreaker: { enable: true, rollback: true },
      healthCheckGracePeriod: cdk.Duration.seconds(60),
      propagateTags: ecs.PropagatedTagSource.SERVICE,
    });
    const scaling = this.service.autoScaleTaskCount({ minCapacity: 1, maxCapacity: 3 });
    scaling.scaleOnCpuUtilization('CpuScaling', {
      targetUtilizationPercent: 60,
      scaleInCooldown: cdk.Duration.minutes(5),
      scaleOutCooldown: cdk.Duration.minutes(2),
    });

    // ----------------------------------------------------------------- ALB
    // Secreto compartido CloudFront → ALB: solo pasa el tráfico con la cabecera correcta.
    const originVerifySecret = new secretsmanager.Secret(this, 'OriginVerifySecret', {
      secretName: resourceName(stage, 'origin-verify'),
      description: `Valor de la cabecera ${ORIGIN_VERIFY_HEADER} entre CloudFront y el ALB`,
      encryptionKey: props.phiKey,
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
    });
    // Referencia dinámica `{{resolve:secretsmanager:...}}`: CloudFormation la resuelve al desplegar
    // (no queda en la plantilla). Rotar = cambiar el secreto y redesplegar AppStack.
    const originVerifyValue = originVerifySecret.secretValue.unsafeUnwrap();

    this.loadBalancer = new elbv2.ApplicationLoadBalancer(this, 'Alb', {
      loadBalancerName: resourceName(stage, 'alb'),
      vpc: props.vpc,
      internetFacing: true,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      securityGroup: props.albSecurityGroup,
      idleTimeout: cdk.Duration.seconds(600),
      dropInvalidHeaderFields: true,
      http2Enabled: true,
      deletionProtection: true,
    });
    this.loadBalancer.logAccessLogs(props.logsBucket, `alb/${stage}`);

    // TODO(TLS hasta el contenedor): con `tlsToContainer=true` el contenedor sirve HTTPS en 3000
    // con certificado autofirmado y el target group habla HTTPS (el ALB no valida la cadena).
    const targetProtocol = cfg.tlsToContainer ? elbv2.ApplicationProtocol.HTTPS : elbv2.ApplicationProtocol.HTTP;
    this.targetGroup = new elbv2.ApplicationTargetGroup(this, 'TargetGroup', {
      targetGroupName: resourceName(stage, 'api'),
      vpc: props.vpc,
      port: containerPort,
      protocol: targetProtocol,
      protocolVersion: elbv2.ApplicationProtocolVersion.HTTP1,
      targetType: elbv2.TargetType.IP,
      // Streams in flight keep flowing from the old task while it drains, and for the 100 s the server
      // waits after SIGTERM on top of that; a shorter drain makes each deploy faster.
      deregistrationDelay: cdk.Duration.seconds(45),
      healthCheck: {
        path: '/api/health',
        protocol: cfg.tlsToContainer ? elbv2.Protocol.HTTPS : elbv2.Protocol.HTTP,
        healthyHttpCodes: '200',
        // A new task counts as healthy after two probes 10 s apart, not 60 s.
        interval: cdk.Duration.seconds(10),
        timeout: cdk.Duration.seconds(5),
        healthyThresholdCount: 2,
        unhealthyThresholdCount: 3,
      },
    });
    this.targetGroup.addTarget(this.service);
    // During a rolling deploy old and new containers answer side by side: a page shell from the new one
    // must get its files from the new one too, so each browser sticks to one container for a while.
    this.targetGroup.enableCookieStickiness(cdk.Duration.hours(1));

    if (props.albHttpsSecurityGroup) this.loadBalancer.addSecurityGroup(props.albHttpsSecurityGroup);

    let listener: elbv2.ApplicationListener;
    if (cfg.certificateArn) {
      listener = this.loadBalancer.addListener('Https', {
        port: 443,
        protocol: elbv2.ApplicationProtocol.HTTPS,
        certificates: [elbv2.ListenerCertificate.fromArn(cfg.certificateArn)],
        sslPolicy: elbv2.SslPolicy.TLS13_RES,
        open: false,
        defaultAction: elbv2.ListenerAction.fixedResponse(403, { contentType: 'application/json', messageBody: '{"error":{"code":"forbidden","message":"forbidden"}}' }),
      });
    } else {
      // Sin certificado ACM (contexto `certificateArn`): listener HTTP 80 SOLO para entornos de
      // desarrollo sin PHI. CloudFront sigue sirviendo HTTPS al navegador, pero el tramo
      // CloudFront→ALB va en claro. En producción `certificateArn` es obligatorio.
      cdk.Annotations.of(this).addWarningV2(
        'helixona:no-certificate',
        'No `certificateArn`: the ALB listens on HTTP 80. Not suitable for PHI.',
      );
      listener = this.loadBalancer.addListener('Http', {
        port: 80,
        protocol: elbv2.ApplicationProtocol.HTTP,
        open: false,
        defaultAction: elbv2.ListenerAction.fixedResponse(403, { contentType: 'application/json', messageBody: '{"error":{"code":"forbidden","message":"forbidden"}}' }),
      });
    }
    listener.addAction('OriginVerified', {
      priority: 10,
      conditions: [elbv2.ListenerCondition.httpHeader(ORIGIN_VERIFY_HEADER, [originVerifyValue])],
      action: elbv2.ListenerAction.forward([this.targetGroup]),
    });

    // ---------------------------------------------------------------- WAF
    // Rutas que llevan texto clínico libre en el cuerpo: el chat, la importación desde Claude
    // (cuerpos de varios MB) y los proyectos (instrucciones largas). Las reglas de cuerpo del Core
    // Rule Set (tamaño > 8 KB, patrones de inyección) las bloquearían o registrarían.
    const chatPathScope: wafv2.CfnWebACL.StatementProperty = {
      orStatement: {
        statements: FREE_TEXT_PATHS.map((searchString) => ({
          byteMatchStatement: {
            fieldToMatch: { uriPath: {} },
            positionalConstraint: 'STARTS_WITH',
            searchString,
            textTransformations: [{ priority: 0, type: 'NONE' }],
          },
        })),
      },
    };
    const cfWebAcl = new wafv2.CfnWebACL(this, 'CloudFrontWebAcl', {
      name: resourceName(stage, 'edge'),
      scope: 'CLOUDFRONT',
      defaultAction: { allow: {} },
      visibilityConfig: { sampledRequestsEnabled: true, cloudWatchMetricsEnabled: true, metricName: resourceName(stage, 'edge') },
      rules: [
        // Rate limit alto por IP: una clínica detrás de NAT comparte IP; 3000 req / 5 min.
        rateLimitRule('RateLimitPerIp', 10, 3000),
        managedRule('AWSManagedRulesAmazonIpReputationList', 20, 'AWSManagedRulesAmazonIpReputationList'),
        managedRule('AWSManagedRulesKnownBadInputsRuleSet', 30, 'AWSManagedRulesKnownBadInputsRuleSet'),
        // Core Rule Set: bloquea en todo el sitio EXCEPTO bajo las rutas de texto libre (chat,
        // importación, proyectos: falsos positivos y cuerpos grandes). El contrato pide "modo count" en esa ruta; se implementa como
        // exclusión por scope-down porque (a) un mismo rule group no puede referenciarse dos veces en
        // un WebACL con scope-downs distintos y (b) `count` seguiría escribiendo el fragmento
        // coincidente (potencial PHI) en el log de WAF. En esa ruta siguen activos el rate limit,
        // KnownBadInputs e IP reputation.
        managedRule('AWSManagedRulesCommonRuleSet', 40, 'AWSManagedRulesCommonRuleSet', {
          scopeDown: { notStatement: { statement: chatPathScope } },
        }),
      ],
    });
    addWafLogging(this, 'CloudFrontWaf', {
      webAcl: cfWebAcl,
      logGroupName: `aws-waf-logs-${resourceName(stage, 'edge')}`,
      encryptionKey: props.phiKey,
    });

    // ---------------------------------------------------------- CloudFront
    const originProtocol = cfg.certificateArn ? cloudfront.OriginProtocolPolicy.HTTPS_ONLY : cloudfront.OriginProtocolPolicy.HTTP_ONLY;
    const albOrigin = new origins.LoadBalancerV2Origin(this.loadBalancer, {
      protocolPolicy: originProtocol,
      httpPort: 80,
      httpsPort: 443,
      originSslProtocols: [cloudfront.OriginSslPolicy.TLS_V1_2],
      // SSE con heartbeats cada 15 s: 60 s de lectura es suficiente margen.
      readTimeout: cdk.Duration.seconds(60),
      keepaliveTimeout: cdk.Duration.seconds(60),
      customHeaders: { [ORIGIN_VERIFY_HEADER]: originVerifyValue },
    });
    const cfCertArn = cfg.cloudFrontCertificateArn ?? cfg.certificateArn;
    const cfCertificate = cfg.domainName && cfCertArn ? acm.Certificate.fromCertificateArn(this, 'CfCertificate', cfCertArn) : undefined;
    if (cfg.domainName && !cfCertArn) {
      throw new Error('`domainName` requiere `certificateArn` o `cloudFrontCertificateArn` (ACM en us-east-1)');
    }

    const apiBehavior: cloudfront.BehaviorOptions = {
      origin: albOrigin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      cachedMethods: cloudfront.CachedMethods.CACHE_GET_HEAD,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      // Reenvía cookies, cabeceras y query al origen (sesión, CSRF, Host).
      originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER,
      compress: false, // SSE: sin buffering por compresión
    };

    this.distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: `Helixona ${stage}: interfaz Claude de la clínica`,
      ...(cfg.domainName && cfCertificate ? { domainNames: [cfg.domainName], certificate: cfCertificate } : {}),
      minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
      sslSupportMethod: cloudfront.SSLMethod.SNI,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100, // Norteamérica + Europa (documentado: TLS termina en POPs)
      webAclId: cfWebAcl.attrArn,
      enableLogging: true,
      logBucket: props.logsBucket,
      logFilePrefix: `cloudfront/${stage}/`,
      logIncludesCookies: false,
      ...(cfg.geoAllowCountries.length > 0 ? { geoRestriction: cloudfront.GeoRestriction.allowlist(...cfg.geoAllowCountries) } : {}),
      defaultBehavior: {
        origin: albOrigin,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
        cachedMethods: cloudfront.CachedMethods.CACHE_GET_HEAD,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER,
        responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
        compress: true,
      },
      additionalBehaviors: {
        '/api/*': apiBehavior,
        // La SPA (index.html) no debe cachearse: siempre al origen.
        '/': { ...apiBehavior, allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD_OPTIONS, compress: true },
        '/index.html': { ...apiBehavior, allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD_OPTIONS, compress: true },
        '/login': { ...apiBehavior, allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD_OPTIONS, compress: true },
      },
    });

    // ------------------------------------------------------------- Outputs
    new cdk.CfnOutput(this, 'DistributionDomainName', { value: this.distribution.distributionDomainName });
    new cdk.CfnOutput(this, 'LoadBalancerDnsName', { value: this.loadBalancer.loadBalancerDnsName });
    new cdk.CfnOutput(this, 'ClusterName', { value: this.cluster.clusterName });
    new cdk.CfnOutput(this, 'ServiceName', { value: this.service.serviceName });
    new cdk.CfnOutput(this, 'TaskRoleArn', { value: this.taskRole.roleArn });

    this.addNagSuppressions(cfg, originVerifySecret);
  }

  /** Política mínima del rol de tarea (§8 del contrato). */
  private attachTaskPolicies(props: AppStackProps): void {
    const { tables } = props;
    const region = this.region;
    const account = this.account;
    const partition = this.partition;

    // Bedrock (solo con llmMode=bedrock): los modelos del catálogo (§6) y los perfiles de inferencia
    // `us.` de Anthropic. Los perfiles cross-region `us.` enrutan a otras regiones de EE.UU.: hacen
    // falta también los ARNs de foundation-model en esas regiones (`us-*`).
    // Con llmMode=anthropic el rol NO tiene permisos de Bedrock: la app usa la Claude API con la clave
    // de Secrets Manager (mínimo privilegio).
    if (props.config.llmMode === 'bedrock') {
      const modelArns = CATALOG_MODEL_IDS.flatMap((modelId) => [
        `arn:${partition}:bedrock:${region}::foundation-model/${modelId}`,
        `arn:${partition}:bedrock:us-*::foundation-model/${modelId}`,
      ]);
      this.taskRole.addToPolicy(
        new iam.PolicyStatement({
          sid: 'BedrockInvokeCatalogModels',
          actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
          resources: [
            ...modelArns,
            // TODO(Mantle): a verificar para el endpoint Mantle (`bedrock-mantle`): si expone otras
            // acciones IAM o ARNs distintos (p. ej. `bedrock:InvokeModel*` sobre perfiles propios).
            `arn:${partition}:bedrock:${region}:${account}:inference-profile/us.anthropic.*`,
          ],
        }),
      );
    }

    // OpenAI's models on Amazon Bedrock (its OpenAI-compatible endpoint, signed with this role): the
    // `us.` cross-Region profiles and the foundation models behind them in the US Regions. Nothing else
    // on Bedrock is granted.
    this.taskRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'BedrockInvokeOpenAiModels',
        actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream', 'bedrock:GetInferenceProfile'],
        resources: [
          `arn:${partition}:bedrock:us-*::foundation-model/openai.gpt-6*`,
          `arn:${partition}:bedrock:${region}:${account}:inference-profile/us.openai.gpt-6*`,
        ],
      }),
    );
    // Creating a response on bedrock-runtime also authorizes `bedrock:InvokeModel` on the account's
    // default project (AWS: "Using the Responses API on the bedrock-runtime endpoint"). The project
    // alone runs nothing: the model itself must also be allowed, and only the OpenAI ones are (above).
    this.taskRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'BedrockDefaultProjectForOpenAiModels',
        actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
        resources: [`arn:${partition}:bedrock:${region}:${account}:project/default`],
      }),
    );

    const rwActions = [
      'dynamodb:GetItem',
      'dynamodb:BatchGetItem',
      'dynamodb:Query',
      'dynamodb:PutItem',
      'dynamodb:UpdateItem',
      'dynamodb:DeleteItem',
      'dynamodb:BatchWriteItem',
      'dynamodb:ConditionCheckItem',
      'dynamodb:DescribeTable',
    ];
    const withIndexes = (t: { tableArn: string }) => [t.tableArn, `${t.tableArn}/index/*`];
    this.taskRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DynamoDbAppTables',
        actions: rwActions,
        resources: [tables.conversations, tables.messages, tables.sessions, tables.usage, tables.projects, tables.training, tables.settings].flatMap(withIndexes),
      }),
    );
    // Daily usage report: the usage table has no per-day index, so the admin listing scans it
    // (one small row per user and day). Scan is granted on that table only.
    this.taskRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DynamoDbScanSmallTables',
        actions: ['dynamodb:Scan'],
        // Usage (daily report), projects (listing) and training (the training log) are small tables
        // without a query-friendly index.
        resources: [tables.usage.tableArn, tables.projects.tableArn, tables.training.tableArn],
      }),
    );
    // Audit: solo escribir y consultar. Además Deny explícito de Update/Delete (append-only).
    this.taskRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DynamoDbAuditAppendOnly',
        actions: ['dynamodb:PutItem', 'dynamodb:Query', 'dynamodb:DescribeTable'],
        resources: withIndexes(tables.audit),
      }),
    );
    this.taskRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DenyAuditMutation',
        effect: iam.Effect.DENY,
        actions: ['dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:BatchWriteItem', 'dynamodb:DeleteTable'],
        resources: withIndexes(tables.audit),
      }),
    );

    this.taskRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'KmsPhiKey',
        actions: ['kms:Decrypt', 'kms:Encrypt', 'kms:GenerateDataKey', 'kms:GenerateDataKey*', 'kms:DescribeKey'],
        resources: [props.phiKey.keyArn],
      }),
    );

    this.taskRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'CognitoUserAdmin',
        actions: [
          'cognito-idp:AdminCreateUser',
          'cognito-idp:AdminDisableUser',
          'cognito-idp:AdminDeleteUser',
          'cognito-idp:AdminEnableUser',
          'cognito-idp:AdminGetUser',
          'cognito-idp:AdminAddUserToGroup',
          'cognito-idp:AdminRemoveUserFromGroup',
          'cognito-idp:AdminSetUserMFAPreference',
          'cognito-idp:AdminSetUserPassword',
          'cognito-idp:AdminListGroupsForUser',
          'cognito-idp:ListUsers',
          'cognito-idp:ListUsersInGroup',
          'cognito-idp:AdminUserGlobalSignOut',
          'cognito-idp:AdminRevokeToken',
          'cognito-idp:RevokeToken',
        ],
        resources: [props.userPool.userPoolArn],
      }),
    );

    // Deleting a conversation or a project removes its files (list by prefix, then delete), and a HEAD on a
    // missing key (an agreement not uploaded yet) is a 404 only when the caller may list that prefix.
    this.taskRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'AttachmentsList',
        actions: ['s3:ListBucket'],
        resources: [props.attachmentsBucket.bucketArn],
        conditions: { StringLike: { 's3:prefix': ['conversations/*', 'projects/*', 'agreements/*'] } },
      }),
    );
    // Adjuntos: solo objetos del bucket propio.
    this.taskRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'AttachmentsObjects',
        actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
        resources: [props.attachmentsBucket.arnForObjects('*')],
      }),
    );

    this.appLogGroup.grantWrite(this.taskRole);
  }

  private addNagSuppressions(cfg: DeployConfig, originVerifySecret: secretsmanager.Secret): void {
    NagSuppressions.addResourceSuppressions(
      this.taskRole,
      [
        {
          id: 'AwsSolutions-IAM5',
          reason: 'Comodines acotados: índices GSI de las tablas propias, objetos del bucket de adjuntos, foundation-models del catálogo en regiones us-* (perfiles cross-region) y perfiles de inferencia us.anthropic.*.',
        },
        { id: 'HIPAA.Security-IAMNoInlinePolicy', reason: 'Política inline generada por CDK, ligada exclusivamente a este rol (no reutilizable), con permisos enumerados por recurso.' },
      ],
      true,
    );
    NagSuppressions.addResourceSuppressionsByPath(
      this,
      `/${this.stackName}/ExecutionRole`,
      [
        { id: 'AwsSolutions-IAM5', reason: 'ecr:GetAuthorizationToken solo admite Resource "*"; el resto se acota al repositorio, los dos secretos y el log group.' },
        { id: 'HIPAA.Security-IAMNoInlinePolicy', reason: 'Política inline generada por CDK ligada solo al rol de ejecución de ECS.' },
      ],
      true,
    );
    NagSuppressions.addResourceSuppressions(
      this.service,
      [{ id: 'HIPAA.Security-IAMNoInlinePolicy', reason: 'Política de autoscaling generada por CDK, ligada solo al rol de Application Auto Scaling.' }],
      true,
    );
    NagSuppressions.addResourceSuppressions(
      this.service.taskDefinition,
      [
        {
          id: 'AwsSolutions-ECS2',
          reason: 'Las variables de entorno son configuración no secreta (modos, nombres de tablas, IDs de Cognito). Los secretos van por Secrets Manager (`secrets`).',
        },
      ],
      true,
    );
    NagSuppressions.addResourceSuppressions(originVerifySecret, [
      { id: 'AwsSolutions-SMG4', reason: 'Rotación coordinada manual: cambiar el valor y redesplegar AppStack (listener + cabecera de CloudFront).' },
      { id: 'HIPAA.Security-SecretsManagerRotationEnabled', reason: 'Rotación coordinada manual (ver README); no es una credencial de acceso a datos.' },
    ]);
    if (!cfg.certificateArn) {
      NagSuppressions.addResourceSuppressions(
        this.loadBalancer,
        [
          { id: 'AwsSolutions-ELB2', reason: 'Access logs habilitados vía logAccessLogs (la regla no lo detecta cuando el bucket es de otro stack).' },
          { id: 'HIPAA.Security-ALBHttpToHttpsRedirection', reason: 'Sin `certificateArn` (solo dev sin PHI) no hay listener HTTPS al que redirigir.' },
          { id: 'HIPAA.Security-ELBv2ACMCertificateRequired', reason: 'Sin `certificateArn` (solo dev sin PHI). En producción el contexto es obligatorio.' },
          { id: 'HIPAA.Security-ELBTlsHttpsListenersOnly', reason: 'Sin `certificateArn` (solo dev sin PHI).' },
        ],
        true,
      );
    }
    NagSuppressions.addResourceSuppressions(
      this.distribution,
      [
        { id: 'AwsSolutions-CFR1', reason: 'Geo-restricción opcional por contexto `geoAllowCountries` (decisión de la clínica: personal en viaje).' },
        ...(cfg.domainName
          ? []
          : [
              { id: 'AwsSolutions-CFR4', reason: 'Con el certificado por defecto de CloudFront (sin dominio propio) no se puede fijar la política TLS del viewer; con `domainName` + certificado se aplica TLSv1.2_2021.' },
              { id: 'HIPAA.Security-CloudFrontDistributionHttpsViewerNoOutdatedSSL', reason: 'Idem: aplica en cuanto se configura dominio propio y certificado ACM.' },
            ]),
        ...(cfg.certificateArn
          ? []
          : [
              { id: 'AwsSolutions-CFR5', reason: 'Sin `certificateArn` (solo dev sin PHI) el origen es HTTP.' },
              { id: 'HIPAA.Security-CloudFrontDistributionNoOutdatedSSL', reason: 'Sin `certificateArn` (solo dev sin PHI) el origen es HTTP.' },
            ]),
      ],
      true,
    );
  }
}
