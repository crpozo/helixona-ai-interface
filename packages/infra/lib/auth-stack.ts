import * as cdk from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import { Construct } from 'constructs';
import { DeployConfig, resourceName } from './config.js';
import { addWafLogging, managedRule, rateLimitRule } from './waf.js';

export interface AuthStackProps extends cdk.StackProps {
  readonly config: DeployConfig;
  readonly phiKey: kms.IKey;
}

/**
 * Identidad: Cognito User Pool sin autoregistro, MFA TOTP obligatoria (línea base HIPAA), app client confidencial
 * (Authorization Code) y WAF regional asociado al pool (sus endpoints son públicos).
 */
export class AuthStack extends cdk.Stack {
  readonly userPool: cognito.UserPool;
  readonly userPoolClient: cognito.UserPoolClient;
  readonly userPoolDomain: cognito.UserPoolDomain;
  /** `https://<prefijo>.auth.<region>.amazoncognito.com` (COGNITO_DOMAIN). */
  readonly cognitoDomainUrl: string;

  constructor(scope: Construct, id: string, props: AuthStackProps) {
    super(scope, id, props);
    const { stage, appBaseUrl, cognitoDomainPrefix } = props.config;

    this.userPool = new cognito.UserPool(this, 'UserPool', {
      userPoolName: resourceName(stage, 'users'),
      selfSignUpEnabled: false,
      signInAliases: { email: true, username: false },
      signInCaseSensitive: false,
      autoVerify: { email: true },
      standardAttributes: {
        email: { required: true, mutable: true },
        fullname: { required: true, mutable: true },
      },
      passwordPolicy: {
        minLength: 12,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
        // Invitations are handed out ahead of training and often sit in a junk folder for a while.
        tempPasswordValidity: cdk.Duration.days(30),
        passwordHistorySize: 12,
      },
      // HIPAA baseline (2026-09-15): MFA required for everyone. Users without an authenticator get
      // the MFA_SETUP challenge, which the in-app sign-in turns into a QR enrollment step. An admin
      // can reset a lost authenticator from the Administration page (AdminSetUserMFAPreference).
      mfa: cognito.Mfa.REQUIRED,
      mfaSecondFactor: { sms: false, otp: true },
      featurePlan: cognito.FeaturePlan.PLUS,
      standardThreatProtectionMode: cognito.StandardThreatProtectionMode.FULL_FUNCTION,
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      deletionProtection: true,
      keepOriginal: { email: true },
      userInvitation: {
        emailSubject: 'Your Helixona AI Assistant account',
        // The password sits on its own line so nothing else (like a period) gets copied with it.
        emailBody:
          '<p>Hello {username},</p>' +
          '<p>Your account for the Helixona AI Assistant has been created. Sign in at <a href="https://ai.helixona.com">ai.helixona.com</a> ' +
          'with this temporary password (copy it exactly, with nothing before or after it):</p>' +
          '<p style="font-size:18px;font-family:monospace"><b>{####}</b></p>' +
          '<p>At your first sign-in you will choose your own password and set up an authenticator app. The temporary password is valid for 30 days.</p>',
      },
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    this.userPool.addGroup('StaffGroup', { groupName: 'staff', description: 'Staff: uses the chat' });
    this.userPool.addGroup('AdminGroup', { groupName: 'admin', description: 'Administration: staff plus user management and audit' });

    this.userPoolClient = this.userPool.addClient('WebClient', {
      userPoolClientName: resourceName(stage, 'web'),
      generateSecret: true,
      // USER_PASSWORD_AUTH: the API runs the password flow server-side (branded in-app sign-in, secret hash);
      // the hosted OAuth code flow stays available as a fallback.
      authFlows: { userSrp: false, userPassword: true, adminUserPassword: false, custom: false },
      oAuth: {
        flows: { authorizationCodeGrant: true, implicitCodeGrant: false, clientCredentials: false },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.PROFILE],
        callbackUrls: [`${appBaseUrl}/api/auth/callback`],
        logoutUrls: [`${appBaseUrl}/login`],
      },
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
      // How long a sign-in step may take (Cognito's default is 3 minutes): setting up the authenticator
      // the first time (install the app, scan, type the code) needs more, or the person starts over
      // and gets a new QR code while their app still holds the old one.
      authSessionValidity: cdk.Duration.minutes(15),
      accessTokenValidity: cdk.Duration.minutes(15),
      idTokenValidity: cdk.Duration.minutes(15),
      refreshTokenValidity: cdk.Duration.hours(12),
      enableTokenRevocation: true,
      preventUserExistenceErrors: true,
    });

    this.userPoolDomain = this.userPool.addDomain('Domain', {
      cognitoDomain: { domainPrefix: cognitoDomainPrefix },
    });
    this.cognitoDomainUrl = `https://${cognitoDomainPrefix}.auth.${this.region}.amazoncognito.com`;

    // ---------------------------------------------------------------- WAF
    const webAcl = new wafv2.CfnWebACL(this, 'UserPoolWebAcl', {
      name: resourceName(stage, 'cognito'),
      scope: 'REGIONAL',
      defaultAction: { allow: {} },
      visibilityConfig: { sampledRequestsEnabled: true, cloudWatchMetricsEnabled: true, metricName: resourceName(stage, 'cognito') },
      rules: [
        managedRule('AWSManagedRulesCommonRuleSet', 10, 'AWSManagedRulesCommonRuleSet'),
        managedRule('AWSManagedRulesKnownBadInputsRuleSet', 20, 'AWSManagedRulesKnownBadInputsRuleSet'),
        managedRule('AWSManagedRulesAmazonIpReputationList', 30, 'AWSManagedRulesAmazonIpReputationList'),
        // Login/MFA: 300 req / 5 min por IP es holgado para humanos y frena fuerza bruta.
        rateLimitRule('RateLimitPerIp', 40, 300),
      ],
    });
    new wafv2.CfnWebACLAssociation(this, 'UserPoolWebAclAssociation', {
      resourceArn: this.userPool.userPoolArn,
      webAclArn: webAcl.attrArn,
    });
    addWafLogging(this, 'UserPoolWaf', {
      webAcl,
      logGroupName: `aws-waf-logs-${resourceName(stage, 'cognito')}`,
      encryptionKey: props.phiKey,
    });

    // ------------------------------------------------------------- Outputs
    new cdk.CfnOutput(this, 'UserPoolId', { value: this.userPool.userPoolId, exportName: resourceName(stage, 'user-pool-id') });
    new cdk.CfnOutput(this, 'UserPoolClientId', { value: this.userPoolClient.userPoolClientId, exportName: resourceName(stage, 'user-pool-client-id') });
    new cdk.CfnOutput(this, 'CognitoDomain', { value: this.cognitoDomainUrl, exportName: resourceName(stage, 'cognito-domain') });
    new cdk.CfnOutput(this, 'FillClientSecretHint', {
      value:
        `aws cognito-idp describe-user-pool-client --user-pool-id ${this.userPool.userPoolId} ` +
        `--client-id ${this.userPoolClient.userPoolClientId} --query UserPoolClient.ClientSecret --output text`,
      description: 'Command that prints the client secret to copy into Secrets Manager (see README)',
    });

  }
}
